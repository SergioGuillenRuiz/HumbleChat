'use strict'
// Almacén de adjuntos direccionado por contenido (sha256). Un archivo por adjunto, cifrado en reposo por bloques (ver vault.js):
// el nombre del archivo es el hash del CONTENIDO, y todo lo que entra se verifica contra él antes de guardarse.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { LIMITS } = require('./constants')
const { Vault } = require('./vault')

const HEX64 = /^[0-9a-f]{64}$/
const { CHUNK, TAG, BLOB_HDR } = Vault

class Blobs {
  constructor(dir, vault = null) {
    this.dir = dir
    this.vault = vault || new Vault(null)
    this.receiving = new Map() // hash -> { fd, hasher, got, total, tmp, peerId, enc }
    fs.mkdirSync(dir, { recursive: true })
    // Restos de descargas interrumpidas.
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.part')) fs.rmSync(path.join(dir, f), { force: true })
  }

  path(h) { return path.join(this.dir, h) }

  has(h) { return HEX64.test(h) && fs.existsSync(this.path(h)) }

  _head(h) {
    let fd
    try {
      fd = fs.openSync(this.path(h), 'r')
      const b = Buffer.alloc(BLOB_HDR)
      const n = fs.readSync(fd, b, 0, BLOB_HDR, 0)
      return b.subarray(0, n)
    } catch { return Buffer.alloc(0) } finally { if (fd !== undefined) fs.closeSync(fd) }
  }

  _sealed(h) { return this.vault.isSealedBlobHead(this._head(h)) }

  /** Tamaño del contenido (no el del archivo cifrado). */
  size(h) {
    try {
      const n = fs.statSync(this.path(h)).size
      return this._sealed(h) ? Vault.blobPlainSize(n) : n
    } catch { return 0 }
  }

  _seal(h, buf) {
    const { header, prefix } = this.vault.newBlobHeader()
    const parts = [header]
    const n = Math.ceil(buf.length / CHUNK)
    for (let i = 0; i < n; i++) parts.push(this.vault.sealBlobChunk(prefix, i, i === n - 1, buf.subarray(i * CHUNK, (i + 1) * CHUNK), h))
    return Buffer.concat(parts)
  }

  put(buf) {
    if (buf.length < 1 || buf.length > LIMITS.blob) throw new Error('Adjunto demasiado grande')
    const h = crypto.createHash('sha256').update(buf).digest('hex')
    if (!this.has(h)) {
      const tmp = this.path(h) + '.part'
      fs.writeFileSync(tmp, this.vault.on ? this._seal(h, buf) : buf, { mode: 0o600 })
      fs.renameSync(tmp, this.path(h))
    }
    return { h, size: buf.length }
  }

  /** Todo el contenido de un adjunto (descifrado). */
  read(h) {
    const raw = fs.readFileSync(this.path(h))
    if (!this.vault.isSealedBlobHead(raw)) return raw // en claro (de antes del cifrado)
    if (!this.vault.on) throw new Error('Adjunto cifrado y sin clave')
    const prefix = raw.subarray(4, BLOB_HDR)
    const n = Math.ceil((raw.length - BLOB_HDR) / (CHUNK + TAG))
    const out = []
    for (let i = 0; i < n; i++) {
      const sealed = raw.subarray(BLOB_HDR + i * (CHUNK + TAG), BLOB_HDR + (i + 1) * (CHUNK + TAG))
      const plain = this.vault.openBlobChunk(prefix, i, i === n - 1, sealed, h)
      if (!plain) { // solo un archivo en claro que empezase casualmente por la marca se acepta así: su contenido coincide con su hash
        if (i === 0 && crypto.createHash('sha256').update(raw).digest('hex') === h) return raw
        throw new Error('Adjunto dañado')
      }
      out.push(plain)
    }
    return Buffer.concat(out)
  }

  /** Guarda una copia descifrada (para «Guardar como…»). */
  async copyTo(h, dest) {
    await fs.promises.writeFile(dest, this.read(h))
  }

  /** Empieza (o reanuda desde cero) la recepción de un adjunto pedido por nosotros. */
  begin(h, total, peerId) {
    if (this.has(h) || this.receiving.has(h)) return false
    if (!HEX64.test(h) || !Number.isInteger(total) || total < 1 || total > LIMITS.blobRecv) return false
    const tmp = this.path(h) + '.part'
    const fd = fs.openSync(tmp, 'w', 0o600)
    let enc = null
    if (this.vault.on) { // se cifra según llega: en disco nunca hay una copia en claro
      const { header, prefix } = this.vault.newBlobHeader()
      fs.writeSync(fd, header)
      enc = { prefix, pending: Buffer.alloc(0), idx: 0, last: Math.ceil(total / CHUNK) - 1 }
    }
    this.receiving.set(h, { fd, hasher: crypto.createHash('sha256'), got: 0, total, tmp, peerId, enc })
    return true
  }

  _flush(r, h) {
    const e = r.enc
    const emit = (chunk) => { fs.writeSync(r.fd, this.vault.sealBlobChunk(e.prefix, e.idx, e.idx === e.last, chunk, h)); e.idx++ }
    while (e.pending.length >= CHUNK) { emit(e.pending.subarray(0, CHUNK)); e.pending = e.pending.subarray(CHUNK) }
    if (r.got === r.total && e.pending.length) { emit(e.pending); e.pending = Buffer.alloc(0) }
  }

  /** @returns {'more'|'done'|'bad'|'ignored'} */
  write(h, offset, data) {
    const r = this.receiving.get(h)
    if (!r) return 'ignored'
    if (offset !== r.got || r.got + data.length > r.total) { this.abort(h); return 'bad' }
    r.hasher.update(data)
    r.got += data.length
    if (r.enc) { r.enc.pending = Buffer.concat([r.enc.pending, data]); this._flush(r, h) } else fs.writeSync(r.fd, data)
    if (r.got < r.total) return 'more'
    fs.closeSync(r.fd)
    this.receiving.delete(h)
    if (r.hasher.digest('hex') !== h) { fs.rmSync(r.tmp, { force: true }); return 'bad' }
    fs.renameSync(r.tmp, this.path(h))
    return 'done'
  }

  abort(h) {
    const r = this.receiving.get(h)
    if (!r) return
    this.receiving.delete(h)
    try { fs.closeSync(r.fd) } catch {}
    fs.rmSync(r.tmp, { force: true })
  }

  abortFrom(peerId) {
    for (const [h, r] of [...this.receiving]) if (r.peerId === peerId) this.abort(h)
  }

  /** El contenido en trozos de transferencia (descifrados), desde el byte `start`. */
  async *stream(h, start = 0) {
    if (!this._sealed(h) || !this.vault.on) {
      yield* fs.createReadStream(this.path(h), { start, highWaterMark: LIMITS.blobChunk })
      return
    }
    const fh = await fs.promises.open(this.path(h), 'r')
    try {
      const fileSize = (await fh.stat()).size
      const head = Buffer.alloc(BLOB_HDR)
      await fh.read(head, 0, BLOB_HDR, 0)
      const prefix = head.subarray(4)
      const n = Math.ceil((fileSize - BLOB_HDR) / (CHUNK + TAG))
      for (let i = Math.floor(start / CHUNK); i < n; i++) {
        const buf = Buffer.alloc(CHUNK + TAG)
        const { bytesRead } = await fh.read(buf, 0, CHUNK + TAG, BLOB_HDR + i * (CHUNK + TAG))
        const plain = this.vault.openBlobChunk(prefix, i, i === n - 1, buf.subarray(0, bytesRead), h)
        if (!plain) throw new Error('Adjunto dañado')
        yield i * CHUNK < start ? plain.subarray(start - i * CHUNK) : plain
      }
    } finally { await fh.close() }
  }

  /** Los adjuntos guardados: hash, bytes en disco y último uso (para liberar espacio: se libera lo que lleva más sin abrirse). */
  list() {
    const out = []
    for (const f of fs.readdirSync(this.dir)) {
      if (!HEX64.test(f)) continue
      try { const st = fs.statSync(this.path(f)); out.push({ h: f, bytes: st.size, used: st.mtimeMs }) } catch {}
    }
    return out
  }

  /** Marca un adjunto como usado ahora (se hace al servirlo a la interfaz). */
  touch(h) { try { const t = new Date(); fs.utimesSync(this.path(h), t, t) } catch {} }

  /** Borra el archivo local (el mensaje y su miniatura se quedan; se vuelve a pedir a los demás si se abre). */
  remove(h) {
    if (!HEX64.test(h) || this.receiving.has(h)) return 0
    try { const n = fs.statSync(this.path(h)).size; fs.rmSync(this.path(h), { force: true }); return n } catch { return 0 }
  }

  /** Cifra los adjuntos que estaban en claro (de antes del cifrado). Se hace en segundo plano, de uno en uno. */
  async migrate() {
    if (!this.vault.on) return 0
    let done = 0
    for (const f of fs.readdirSync(this.dir)) {
      if (!HEX64.test(f) || this._sealed(f)) continue
      try {
        const raw = fs.readFileSync(this.path(f))
        if (crypto.createHash('sha256').update(raw).digest('hex') !== f) continue // no es lo que dice ser: no se toca
        const tmp = this.path(f) + '.part'
        fs.writeFileSync(tmp, this._seal(f, raw), { mode: 0o600 })
        fs.renameSync(tmp, this.path(f))
        done++
      } catch {}
      await new Promise((r) => setImmediate(r))
    }
    return done
  }
}

module.exports = { Blobs }
