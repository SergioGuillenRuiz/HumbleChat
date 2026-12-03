'use strict'
// Descargas seguras para los servidores de juego integrados (sin Electron). Reglas, todas a propósito:
//  · solo HTTPS y solo a los servidores de una lista (`allowHost`): ni los redireccionamientos pueden llevar a otro sitio;
//  · como mucho 5 redireccionamientos, un tope de tamaño y un plazo sin recibir nada (si se atasca, se corta);
//  · lo descargado se comprueba contra la huella que da el propio servicio (sha1 o sha256) ANTES de dejarlo en su sitio: se escribe en un
//    archivo temporal y solo si coincide se renombra; si no, se borra y se lanza un error.
const https = require('https')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const MAX_REDIRECTS = 5
const IDLE_MS = 20_000

class DownloadError extends Error {
  constructor(code, message) { super(message); this.name = 'DownloadError'; this.code = code }
}

/** ¿Es un servidor permitido? `list` = nombres exactos o `*.dominio`. */
function hostAllowed(host, list) {
  const h = String(host || '').toLowerCase()
  return (list || []).some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p))
}

/** Abre la URL siguiendo redireccionamientos solo hacia servidores permitidos. Devuelve la respuesta (con el cuerpo sin leer). */
function open(url, { allowHost, signal, headers, _hops = 0, request = https.request } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch { return reject(new DownloadError('url', 'Dirección no válida.')) }
    if (u.protocol !== 'https:') return reject(new DownloadError('proto', 'Solo se descarga por HTTPS.'))
    if (!hostAllowed(u.hostname, allowHost)) return reject(new DownloadError('host', `No se descarga desde ${u.hostname}: no está en la lista de servidores permitidos.`))
    if (signal?.aborted) return reject(new DownloadError('abort', 'Cancelado.'))
    const req = request(u, { method: 'GET', headers: { 'user-agent': 'Pchat', accept: '*/*', ...headers }, timeout: IDLE_MS }, (res) => {
      const code = res.statusCode || 0
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume()
        if (_hops >= MAX_REDIRECTS) return reject(new DownloadError('redirects', 'Demasiados redireccionamientos.'))
        let next
        try { next = new URL(res.headers.location, u).toString() } catch { return reject(new DownloadError('url', 'Redireccionamiento no válido.')) }
        return open(next, { allowHost, signal, headers, _hops: _hops + 1, request }).then(resolve, reject)
      }
      if (code !== 200) { res.resume(); return reject(new DownloadError('http', `El servidor contestó ${code}.`)) }
      resolve(res)
    })
    req.on('timeout', () => req.destroy(new DownloadError('timeout', 'El servidor no contesta.')))
    req.on('error', (e) => reject(e instanceof DownloadError ? e : new DownloadError('net', 'Sin conexión con el servidor de descargas: ' + (e.code || e.message))))
    const onAbort = () => req.destroy(new DownloadError('abort', 'Cancelado.'))
    signal?.addEventListener?.('abort', onAbort, { once: true })
    req.end()
  })
}

/** Descarga un JSON pequeño (listas de versiones, etc.). */
async function fetchJson(url, { allowHost, signal, maxBytes = 8 * 1024 * 1024, request } = {}) {
  const res = await open(url, { allowHost, signal, request })
  const chunks = []
  let n = 0
  for await (const c of res) {
    n += c.length
    if (n > maxBytes) { res.destroy(); throw new DownloadError('size', 'La respuesta es demasiado grande.') }
    chunks.push(c)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new DownloadError('json', 'El servidor contestó algo que no se entiende.') }
}

/**
 * Descarga un archivo y comprueba su huella antes de dejarlo en `dest`.
 * @param {string} url
 * @param {string} dest
 * @param {{allowHost:string[], sha1?:string, sha256?:string, size?:number, maxBytes?:number, onProgress?:(done:number,total:number)=>void, signal?:AbortSignal, request?:Function}} o
 */
async function download(url, dest, o = {}) {
  const algo = o.sha256 ? 'sha256' : o.sha1 ? 'sha1' : null
  const want = String(o.sha256 || o.sha1 || '').toLowerCase()
  if (!algo || !/^[0-9a-f]{40,64}$/.test(want)) throw new DownloadError('hash', 'Falta la huella para comprobar la descarga: no se descarga nada sin poder comprobarlo.') // falla cerrado
  const maxBytes = o.maxBytes ?? 600 * 1024 * 1024
  const res = await open(url, o)
  const total = Number(res.headers['content-length']) || o.size || 0
  if (total && total > maxBytes) { res.destroy(); throw new DownloadError('size', 'El archivo es demasiado grande.') }
  await fs.promises.mkdir(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.part`
  const hash = crypto.createHash(algo)
  const out = fs.createWriteStream(tmp)
  let done = 0
  let lastTick = 0
  let ended = false // la respuesta llegó entera (si se corta a medias, `finish` del archivo no basta para darla por buena)
  try {
    await new Promise((resolve, reject) => {
      res.on('data', (c) => {
        done += c.length
        if (done > maxBytes) return res.destroy(new DownloadError('size', 'El archivo es demasiado grande.'))
        hash.update(c)
        if (o.onProgress && Date.now() - lastTick > 250) { lastTick = Date.now(); try { o.onProgress(done, total) } catch {} }
      })
      res.on('end', () => { ended = true })
      res.on('error', (e) => reject(e instanceof DownloadError ? e : new DownloadError('net', 'Se cortó la descarga.')))
      res.on('aborted', () => reject(new DownloadError('net', 'Se cortó la descarga.')))
      out.on('error', reject)
      out.on('finish', resolve)
      res.pipe(out)
    })
    if (!ended) throw new DownloadError('net', 'Se cortó la descarga.')
    if (hash.digest('hex') !== want) throw new DownloadError('hash', 'La descarga está dañada o no es la oficial (la huella no coincide): se descarta.')
    if (o.size && done !== o.size) throw new DownloadError('size', 'La descarga no tiene el tamaño esperado: se descarta.')
    await fs.promises.rename(tmp, dest)
    try { o.onProgress?.(done, total || done) } catch {}
    return { bytes: done }
  } catch (e) {
    out.destroy()
    await fs.promises.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

module.exports = { download, fetchJson, hostAllowed, DownloadError, MAX_REDIRECTS }
