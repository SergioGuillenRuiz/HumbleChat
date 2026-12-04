'use strict'
// Archivos .tar.gz mínimos para las copias de seguridad de los servidores de juego: sin dependencias y sin Electron.
// Solo escribe y lee lo que escribe él mismo: archivos normales y carpetas (nada de enlaces, dispositivos ni rutas fuera de la carpeta).
// Al LEER, todo lo que venga raro se rechaza (una copia manipulada no puede escribir fuera de la carpeta de destino ni llenar el disco:
// hay topes de archivos y de bytes que se comprueban con lo que DECLARA la cabecera y con lo que de verdad llega).
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')

const BLOCK = 512
const LIMITS = Object.freeze({ MAX_BYTES: 12 * 1024 ** 3, MAX_FILES: 200_000, NAME_MAX: 1024 })

const oct = (n, len) => Buffer.from(Math.max(0, Math.floor(n)).toString(8).padStart(len - 1, '0') + '\0', 'latin1')

function header(name, { size = 0, mode = 0o644, mtime = 0, type = '0' }) {
  const b = Buffer.alloc(BLOCK)
  const nb = Buffer.from(name, 'utf8')
  nb.copy(b, 0, 0, Math.min(100, nb.length))
  oct(mode & 0o7777, 8).copy(b, 100)
  oct(0, 8).copy(b, 108); oct(0, 8).copy(b, 116)
  oct(size, 12).copy(b, 124)
  oct(mtime, 12).copy(b, 136)
  b.fill(0x20, 148, 156) // la suma se calcula con este campo en blanco
  b.write(type, 156, 'latin1')
  b.write('ustar\0', 257, 'latin1'); b.write('00', 263, 'latin1')
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += b[i]
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return b
}

/** Un nombre de archivo de la copia: ruta relativa con «/», sin «..», sin letras de unidad ni barras invertidas. Devuelve null si no vale. */
function cleanRel(name) {
  if (typeof name !== 'string' || !name || name.length > LIMITS.NAME_MAX) return null
  if (/[\u0000-\u001f\\:]/.test(name) || name.startsWith('/')) return null
  const parts = name.replace(/\/+$/, '').split('/')
  for (const p of parts) if (!p || p === '.' || p === '..') return null
  return parts.join('/')
}

/**
 * Escribe un .tar.gz con lo que se le da. `entries`: `{rel, abs?, dir?, size?, mode?, mtimeMs?}` (los archivos se leen de `abs`).
 * Se escribe en `dest + '.part'` y se renombra al final: nunca queda una copia a medias con el nombre bueno.
 * Un archivo que cambia mientras se copia (servidor encendido) se ajusta a lo que dijo su cabecera: se rellena con ceros o se recorta.
 * @returns {Promise<{files:number, bytes:number}>}
 */
async function writeArchive(dest, entries, { signal, onProgress, level = 6 } = {}) {
  const part = dest + '.part'
  let files = 0
  let bytes = 0
  async function* gen() {
    for (const e of entries) {
      if (signal?.aborted) throw new Error('Cancelado.')
      const rel = cleanRel(e.rel)
      if (!rel) continue
      const mtime = Math.floor((e.mtimeMs || 0) / 1000)
      const nameBytes = Buffer.byteLength(rel + (e.dir ? '/' : ''))
      const full = e.dir ? rel + '/' : rel
      if (nameBytes > 100) { // nombre largo (extensión de GNU: una entrada «L» antes de la buena)
        const data = Buffer.from(full + '\0', 'utf8')
        yield header('././@LongLink', { size: data.length, type: 'L', mode: 0 })
        yield data
        const pad = (BLOCK - (data.length % BLOCK)) % BLOCK
        if (pad) yield Buffer.alloc(pad)
      }
      if (e.dir) { yield header(full, { type: '5', mode: 0o755, mtime }); continue }
      const size = Math.max(0, Math.floor(e.size || 0))
      if (size >= 8 ** 11) continue // no cabe en la cabecera: no se copia
      yield header(full, { size, mode: (e.mode & 0o111) ? 0o755 : 0o644, mtime })
      let left = size
      try {
        for await (const chunk of fs.createReadStream(e.abs, { highWaterMark: 256 * 1024 })) {
          if (left <= 0) break
          const c = chunk.length > left ? chunk.subarray(0, left) : chunk
          left -= c.length; bytes += c.length
          yield c
          if (signal?.aborted) throw new Error('Cancelado.')
        }
      } catch (err) { if (err.message === 'Cancelado.') throw err } // un archivo que desaparece a mitad: se rellena y se sigue
      if (left > 0) yield Buffer.alloc(left)
      const pad = (BLOCK - (size % BLOCK)) % BLOCK
      if (pad) yield Buffer.alloc(pad)
      files++
      if (onProgress && (files & 15) === 0) onProgress({ files, bytes })
    }
    yield Buffer.alloc(BLOCK * 2)
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    await pipeline(Readable.from(gen(), { objectMode: false }), zlib.createGzip({ level }), fs.createWriteStream(part), signal ? { signal } : {})
    fs.renameSync(part, dest)
  } catch (e) {
    try { fs.rmSync(part, { force: true }) } catch {}
    throw e
  }
  onProgress?.({ files, bytes })
  return { files, bytes }
}

/**
 * Descomprime una copia en `destDir` (una carpeta NUEVA que crea quien llama). Solo acepta archivos normales y carpetas con rutas limpias;
 * lo demás (enlaces, dispositivos, rutas absolutas, «..») hace fallar toda la extracción.
 * @returns {Promise<{files:number, bytes:number, top:string[]}>} `top` = nombres de primer nivel
 */
async function extractArchive(file, destDir, { maxBytes = LIMITS.MAX_BYTES, maxFiles = LIMITS.MAX_FILES, signal } = {}) {
  fs.mkdirSync(destDir, { recursive: true })
  const root = path.resolve(destDir)
  const top = new Set()
  let files = 0
  let bytes = 0
  let buf = Buffer.alloc(0)
  let cur = null // { fh, left, pad } | { name: Buffer[], left, pad, long: true }
  let longName = null
  let ended = false
  const bad = (m) => { throw new Error('La copia no es válida: ' + m) }
  const dest = (rel) => {
    const abs = path.resolve(root, ...rel.split('/'))
    if (abs !== root && !abs.startsWith(root + path.sep)) bad('una ruta se sale de la carpeta')
    return abs
  }
  const input = fs.createReadStream(file).pipe(zlib.createGunzip())
  try {
    for await (const chunk of input) {
      if (signal?.aborted) throw new Error('Cancelado.')
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      for (;;) {
        if (ended) { buf = Buffer.alloc(0); break }
        if (cur) {
          if (cur.left > 0) {
            const n = Math.min(cur.left, buf.length)
            if (!n) break
            const part = buf.subarray(0, n)
            buf = buf.subarray(n)
            cur.left -= n
            if (cur.long) cur.name.push(part)
            else { await cur.fh.write(part); bytes += n; if (bytes > maxBytes) bad('es demasiado grande') }
            if (cur.left > 0) break
            if (cur.fh) { await cur.fh.close(); cur.fh = null }
          }
          if (cur.pad > 0) {
            const n = Math.min(cur.pad, buf.length)
            buf = buf.subarray(n); cur.pad -= n
            if (cur.pad > 0) break
          }
          if (cur.long) longName = Buffer.concat(cur.name).toString('utf8').replace(/\0.*$/s, '')
          cur = null
          continue
        }
        if (buf.length < BLOCK) break
        const h = buf.subarray(0, BLOCK)
        buf = buf.subarray(BLOCK)
        if (h.every((x) => x === 0)) { ended = true; continue }
        // suma de comprobación de la cabecera
        let sum = 0
        for (let i = 0; i < BLOCK; i++) sum += (i >= 148 && i < 156) ? 0x20 : h[i]
        const want = parseInt(h.toString('latin1', 148, 154).replace(/\0.*$/, '').trim() || 'x', 8)
        if (sum !== want) bad('una cabecera está dañada')
        const type = String.fromCharCode(h[156] || 0x30)
        const size = parseInt(h.toString('latin1', 124, 135).replace(/\0.*$/, '').trim() || '0', 8)
        if (!Number.isFinite(size) || size < 0) bad('un tamaño no es válido')
        const pad = (BLOCK - (size % BLOCK)) % BLOCK
        if (type === 'L') {
          if (size > LIMITS.NAME_MAX + 8) bad('un nombre es demasiado largo')
          cur = { long: true, name: [], left: size, pad }
          continue
        }
        let name = longName ?? h.toString('utf8', 0, 100).replace(/\0.*$/s, '')
        longName = null
        const rel = cleanRel(name)
        if (!rel) bad('un nombre de archivo no es válido')
        if (rel.startsWith('.pchat-')) bad('un nombre está reservado')
        if (type === '5') { fs.mkdirSync(dest(rel), { recursive: true }); top.add(rel.split('/')[0]); continue }
        if (type !== '0' && type !== '\0') bad('hay algo que no es un archivo ni una carpeta')
        if (++files > maxFiles) bad('tiene demasiados archivos')
        if (bytes + size > maxBytes) bad('es demasiado grande')
        const abs = dest(rel)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        top.add(rel.split('/')[0])
        const mode = parseInt(h.toString('latin1', 100, 107).trim() || '644', 8)
        const fh = await fs.promises.open(abs, 'wx', (mode & 0o111) ? 0o755 : 0o644) // 'wx': jamás pisa ni sigue lo que ya hubiera
        cur = { fh, left: size, pad }
        if (size === 0) { await fh.close(); cur.fh = null }
      }
    }
    if (cur && cur.left > 0) bad('está cortada')
  } finally {
    try { await cur?.fh?.close() } catch {}
    input.destroy()
  }
  return { files, bytes, top: [...top] }
}

module.exports = { writeArchive, extractArchive, cleanRel, LIMITS }
