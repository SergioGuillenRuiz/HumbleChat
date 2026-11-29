'use strict'
// Cifrado en reposo. Todo lo que la aplicación guarda en disco (historial, adjuntos, identidad, claves de sala, gobierno) pasa por
// aquí: fuera de la aplicación son bytes sin sentido. La clave (32 bytes) la pone quien lo usa (el proceso principal la guarda en
// el llavero del sistema; ver main/vaultkey.js); aquí no se guarda nada. Sin clave (`new Vault(null)`: pruebas) todo queda en claro.
//
// Formatos (AES-256-GCM, nonce aleatorio de 96 bits, el contexto va como dato autenticado: un trozo no sirve en otro sitio):
//   línea     '~' + base64(nonce ‖ cifrado ‖ etiqueta)             registro de eventos (una por línea)
//   archivo   'HCV1' ‖ nonce ‖ cifrado ‖ etiqueta                  identidad, claves de sala, gobierno
//   adjunto   'HCB1' ‖ prefijo(8) ‖ bloques de 48 KiB cifrados      acceso aleatorio por bloque; el último lleva una marca (no se puede truncar)
const fs = require('fs')
const crypto = require('crypto')

const FILE_MAGIC = Buffer.from('HCV1')
const BLOB_MAGIC = Buffer.from('HCB1')
const NONCE = 12
const TAG = 16
const BLOB_HDR = 12 // magia(4) + prefijo del nonce(8)
const CHUNK = 48 * 1024 // = LIMITS.blobChunk: cada bloque descifrado es justo un trozo de transferencia

class Vault {
  /** @param {Buffer|string|null} key 32 bytes (o 64 hex), o null para no cifrar */
  constructor(key = null) {
    if (key) {
      this.key = Buffer.isBuffer(key) ? Buffer.from(key) : Buffer.from(String(key), 'hex')
      if (this.key.length !== 32) throw new Error('La clave de cifrado debe tener 32 bytes')
    } else this.key = null
  }

  get on() { return !!this.key }

  _seal(plain, nonce, ctx) {
    const c = crypto.createCipheriv('aes-256-gcm', this.key, nonce)
    c.setAAD(Buffer.from(ctx))
    const ct = Buffer.concat([c.update(plain), c.final()])
    return Buffer.concat([ct, c.getAuthTag()])
  }

  _open(sealed, nonce, ctx) {
    if (sealed.length < TAG) return null
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', this.key, nonce)
      d.setAAD(Buffer.from(ctx))
      d.setAuthTag(sealed.subarray(sealed.length - TAG))
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()])
    } catch { return null }
  }

  // ── líneas ──

  sealLine(text, ctx = 'log') {
    if (!this.on) return text
    const nonce = crypto.randomBytes(NONCE)
    return '~' + Buffer.concat([nonce, this._seal(Buffer.from(text, 'utf8'), nonce, ctx)]).toString('base64')
  }

  /** @returns {{text:string, plain:boolean}|null} null si está cifrada y no se puede abrir (sin clave o clave distinta) */
  openLine(line, ctx = 'log') {
    if (line[0] !== '~') return { text: line, plain: true }
    if (!this.on) return null
    const buf = Buffer.from(line.slice(1), 'base64')
    if (buf.length < NONCE + TAG) return null
    const plain = this._open(buf.subarray(NONCE), buf.subarray(0, NONCE), ctx)
    return plain ? { text: plain.toString('utf8'), plain: false } : null
  }

  // ── archivos pequeños ──

  isSealedFile(buf) { return buf.length >= FILE_MAGIC.length + NONCE + TAG && buf.subarray(0, 4).equals(FILE_MAGIC) }

  sealFile(buf, ctx) {
    if (!this.on) return buf
    const nonce = crypto.randomBytes(NONCE)
    return Buffer.concat([FILE_MAGIC, nonce, this._seal(buf, nonce, ctx)])
  }

  /** El contenido, o null si está cifrado y no se puede abrir. Un archivo en claro (de antes del cifrado) se devuelve tal cual. */
  openFile(buf, ctx) {
    if (!this.isSealedFile(buf)) return buf
    if (!this.on) return null
    return this._open(buf.subarray(4 + NONCE), buf.subarray(4, 4 + NONCE), ctx)
  }

  /** Escritura atómica (temporal + renombrar). */
  writeFile(file, buf, ctx, mode = 0o600) {
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, this.sealFile(buf, ctx), { mode })
    fs.renameSync(tmp, file)
  }

  /**
   * Lee un JSON guardado con writeJson. Si estaba en claro (versión anterior) y ahora hay clave, lo vuelve a guardar cifrado.
   * @returns {object|null} null si no existe o no es JSON; lanza si está cifrado y no se puede abrir (para no pisarlo por error)
   */
  readJson(file, ctx) {
    let raw
    try { raw = fs.readFileSync(file) } catch { return null }
    const plain = this.openFile(raw, ctx)
    if (!plain) throw new Error(`No se puede descifrar ${file.split(/[\\/]/).pop()}: falta la clave de cifrado o es otra`)
    let data
    try { data = JSON.parse(plain.toString('utf8')) } catch { return null }
    if (this.on && !this.isSealedFile(raw)) { try { this.writeFile(file, plain, ctx) } catch {} } // migración: queda cifrado
    return data
  }

  writeJson(file, data, ctx, mode = 0o600) {
    this.writeFile(file, Buffer.from(JSON.stringify(data)), ctx, mode)
  }

  // ── adjuntos por bloques ──

  /** Tamaño del archivo de un adjunto cifrado con `plainSize` bytes. */
  static blobFileSize(plainSize) { return BLOB_HDR + plainSize + Math.ceil(plainSize / CHUNK) * TAG }

  /** Tamaño del contenido de un adjunto a partir del tamaño de su archivo cifrado. */
  static blobPlainSize(fileSize) {
    const body = fileSize - BLOB_HDR
    return body - Math.ceil(body / (CHUNK + TAG)) * TAG
  }

  isSealedBlobHead(head) { return head.length >= BLOB_HDR && head.subarray(0, 4).equals(BLOB_MAGIC) }

  newBlobHeader() {
    const prefix = crypto.randomBytes(8)
    return { header: Buffer.concat([BLOB_MAGIC, prefix]), prefix }
  }

  _blobNonce(prefix, i) {
    const n = Buffer.alloc(NONCE)
    prefix.copy(n, 0)
    n.writeUInt32BE(i, 8)
    return n
  }

  sealBlobChunk(prefix, i, final, plain, h) {
    return this._seal(plain, this._blobNonce(prefix, i), `blob:${h}:${final ? 1 : 0}`)
  }

  openBlobChunk(prefix, i, final, sealed, h) {
    return this._open(sealed, this._blobNonce(prefix, i), `blob:${h}:${final ? 1 : 0}`)
  }
}

Vault.CHUNK = CHUNK
Vault.TAG = TAG
Vault.BLOB_HDR = BLOB_HDR

module.exports = { Vault }
