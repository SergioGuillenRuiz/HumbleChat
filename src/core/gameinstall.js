'use strict'
// Instalación automática de un servidor de Minecraft (la otra mitad de «Tus servidores»: quien no tiene la carpeta del servidor deja que Pchat la
// monte). Sin Electron. Es lo ÚNICO que Pchat descarga de internet para los servidores, y solo cuando la persona lo pide con el botón:
//   · el `server.jar` oficial de Minecraft (el que publica Mojang, con la versión que ella elija), y
//   · si no hay en el equipo un Java suficientemente nuevo, el Java que el propio Mojang publica para esa versión.
// SEGURIDAD (no la aflojes): (1) solo se habla con los servidores de Mojang (`HOSTS`, https, sin credenciales, sin puertos raros; las redirecciones
// se vuelven a comprobar); (2) TODO lo que se baja se verifica con el SHA-1 que da Mojang y con su tamaño antes de dejarlo en su sitio (se escribe
// en un `.part` y se renombra al acabar); (3) topes de tamaño y de número de archivos; (4) los nombres de archivo del Java se validan (nada de `..`,
// rutas absolutas ni enlaces) y no se escribe fuera de su carpeta; (5) nada se ejecuta aquí: solo se baja y se coloca. Quien enciende el servidor es
// `gamehost.js`, como con cualquier otra carpeta.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const http = require('http')
const https = require('https')

const HOSTS = Object.freeze(['piston-meta.mojang.com', 'piston-data.mojang.com', 'launchermeta.mojang.com', 'launcher.mojang.com'])
const META = 'https://piston-meta.mojang.com'
const MANIFEST = '/mc/game/version_manifest_v2.json'
const RUNTIMES = '/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json'

const LIMITS = Object.freeze({
  JSON_BYTES: 8 * 1024 * 1024, SERVER_BYTES: 300 * 1024 * 1024, RUNTIME_BYTES: 700 * 1024 * 1024, FILE_BYTES: 300 * 1024 * 1024,
  RUNTIME_FILES: 6000, REDIRECTS: 3, STALL_MS: 30_000, CONCURRENCY: 6, VERSIONS: 30
})
const VERSION_ID = /^[0-9][0-9A-Za-z._-]{0,30}$/
const COMPONENT = /^[a-z0-9][a-z0-9._-]{0,40}$/i

/** Cómo se llama esta plataforma en el índice de Java de Mojang (null = Mojang no publica Java para ella). */
function runtimeKey(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return arch === 'arm64' ? 'windows-arm64' : arch === 'ia32' ? 'windows-x86' : 'windows-x64'
  if (platform === 'linux') return arch === 'x64' ? 'linux' : arch === 'ia32' ? 'linux-i386' : null
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-os-arm64' : 'mac-os'
  return null
}

/** Un nombre de archivo de un manifiesto, comprobado: relativo, sin `..`, sin separadores raros. null si no vale. */
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 300 || /[\0\\:]/.test(rel) || rel.startsWith('/')) return null
  const parts = rel.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return parts.join('/')
}

class InstallError extends Error {}
const fail = (m) => { throw new InstallError(m) }

class Installer {
  /**
   * @param {object} [o]
   * @param {string} [o.meta] raíz del índice de Mojang (solo pruebas: un servidor local)
   * @param {string[]} [o.origins] orígenes extra permitidos (solo pruebas: el servidor local)
   * @param {object} [o.limits] solo pruebas: acorta topes
   * @param {(m:string)=>void} [o.log]
   */
  constructor(o = {}) {
    this.meta = o.meta || META
    this.origins = new Set(o.origins || [])
    this.limits = { ...LIMITS }
    for (const [k, v] of Object.entries(o.limits || {})) if (k in LIMITS && Number.isFinite(v) && v > 0 && v <= LIMITS[k]) this.limits[k] = v // solo acorta
    this.log = o.log || (() => {})
    this._manifest = null
  }

  // ───────────── Red ─────────────
  _allowed(href) {
    let u
    try { u = new URL(href) } catch { return null }
    if (u.username || u.password) return null
    if (this.origins.has(u.origin)) return u
    if (u.protocol === 'https:' && HOSTS.includes(u.hostname) && (u.port === '' || u.port === '443')) return u
    return null
  }

  /** GET con redirecciones vigiladas; `onData(chunk)` recibe el cuerpo; falla si pasa de `max` bytes o se queda parado. */
  _get(href, { max, onData, signal, redirects = 0 }) {
    return new Promise((resolve, reject) => {
      const u = this._allowed(href)
      if (!u) return reject(new InstallError('Dirección no permitida: solo hablo con los servidores de Mojang.'))
      if (signal?.aborted) return reject(new InstallError('Cancelado.'))
      const lib = u.protocol === 'http:' ? http : https
      let finished = false
      let stall
      const end = (err, val) => {
        if (finished) return
        finished = true
        clearTimeout(stall)
        signal?.removeEventListener('abort', onAbort)
        err ? reject(err) : resolve(val)
      }
      const req = lib.get(u, { headers: { 'user-agent': 'Pchat', accept: '*/*' } }, (res) => {
        const code = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume()
          if (redirects >= this.limits.REDIRECTS) return end(new InstallError('Demasiadas redirecciones.'))
          let next
          try { next = new URL(res.headers.location, u).href } catch { return end(new InstallError('Redirección no válida.')) }
          return this._get(next, { max, onData, signal, redirects: redirects + 1 }).then((v) => end(null, v), (e) => end(e))
        }
        if (code !== 200) { res.resume(); return end(new InstallError(`Mojang no ha contestado como se esperaba (${code}).`)) }
        const len = Number(res.headers['content-length'])
        if (Number.isFinite(len) && len > max) { res.destroy(); return end(new InstallError('El archivo es más grande de lo esperado.')) }
        let n = 0
        const arm = () => { clearTimeout(stall); stall = setTimeout(() => { req.destroy(); end(new InstallError('La descarga se ha quedado parada. Revisa tu conexión y vuelve a intentarlo.')) }, this.limits.STALL_MS) }
        arm()
        res.on('data', (c) => {
          n += c.length
          if (n > max) { req.destroy(); return end(new InstallError('El archivo es más grande de lo esperado.')) }
          arm()
          try { onData(c) } catch (e) { req.destroy(); end(e) }
        })
        res.on('end', () => end(null, n))
        res.on('error', (e) => end(new InstallError('Se cortó la descarga: ' + e.message)))
        res.on('aborted', () => end(new InstallError('Se cortó la descarga.')))
      })
      const onAbort = () => { req.destroy(); end(new InstallError('Cancelado.')) }
      signal?.addEventListener('abort', onAbort, { once: true })
      req.on('error', (e) => end(new InstallError('No he podido conectar con Mojang: ' + (e.code || e.message))))
    })
  }

  async _json(href, { sha1, signal } = {}) {
    const chunks = []
    const h = crypto.createHash('sha1')
    await this._get(href, { max: this.limits.JSON_BYTES, signal, onData: (c) => { chunks.push(c); h.update(c) } })
    if (sha1 && h.digest('hex') !== sha1) fail('Lo que ha dado Mojang no coincide con su firma (SHA-1). No lo uso.')
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return fail('Mojang ha dado una respuesta que no entiendo.') }
  }

  /** Baja `href` a `dest` comprobando tamaño y SHA-1. Nada queda en `dest` si falla. */
  async _file(href, dest, { sha1, size, max, onBytes, signal, mode }) {
    const part = dest + '.part'
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const out = fs.openSync(part, 'w', mode === undefined ? 0o644 : mode)
    const h = crypto.createHash('sha1')
    let n = 0
    try {
      await this._get(href, { max: Math.min(max, Number.isFinite(size) ? size : max), signal, onData: (c) => { fs.writeSync(out, c); h.update(c); n += c.length; onBytes?.(c.length) } })
      fs.closeSync(out)
      if (Number.isFinite(size) && n !== size) fail('Un archivo ha llegado incompleto.')
      if (!sha1 || h.digest('hex') !== sha1) fail('Un archivo descargado no coincide con su firma (SHA-1). Lo he descartado.')
      fs.renameSync(part, dest)
      if (mode !== undefined) fs.chmodSync(dest, mode)
    } catch (e) {
      try { fs.closeSync(out) } catch {}
      try { fs.unlinkSync(part) } catch {}
      throw e
    }
  }

  // ───────────── Versiones ─────────────
  async versions({ signal } = {}) {
    if (!this._manifest || Date.now() - this._manifest.at > 10 * 60_000) {
      const m = await this._json(this.meta + MANIFEST, { signal })
      const list = (Array.isArray(m?.versions) ? m.versions : []).filter((v) => v && v.type === 'release' && typeof v.id === 'string' && VERSION_ID.test(v.id) && typeof v.url === 'string' && /^[0-9a-f]{40}$/.test(v.sha1 || ''))
      if (!list.length) fail('Mojang no ha dado ninguna versión.')
      const latest = typeof m?.latest?.release === 'string' && list.some((v) => v.id === m.latest.release) ? m.latest.release : list[0].id
      this._manifest = { at: Date.now(), latest, list }
    }
    const { latest, list } = this._manifest
    return { latest, versions: list.slice(0, this.limits.VERSIONS).map((v) => ({ id: v.id })) }
  }

  // ───────────── Instalar ─────────────
  /**
   * Deja en `dir` el `server.jar` de la versión pedida. Devuelve lo que hace falta saber de su Java.
   * @returns {Promise<{version:string, jar:string, major:number, component:string, bytes:number}>}
   */
  async installServer({ version, dir, onProgress, signal }) {
    if (typeof version !== 'string' || !VERSION_ID.test(version)) fail('Versión no válida.')
    await this.versions({ signal })
    const entry = this._manifest.list.find((v) => v.id === version)
    if (!entry) fail('Esa versión de Minecraft no está en la lista de Mojang.')
    onProgress?.({ step: 'meta', pct: 2 })
    const vj = await this._json(entry.url, { sha1: entry.sha1, signal })
    const dl = vj?.downloads?.server
    if (!dl || typeof dl.url !== 'string' || !/^[0-9a-f]{40}$/.test(dl.sha1 || '') || !Number.isInteger(dl.size) || dl.size <= 0) fail('Esta versión no tiene servidor oficial para descargar.')
    if (dl.size > this.limits.SERVER_BYTES) fail('El servidor es más grande de lo esperado.')
    const major = Number.isInteger(vj?.javaVersion?.majorVersion) ? vj.javaVersion.majorVersion : 8
    const component = typeof vj?.javaVersion?.component === 'string' && COMPONENT.test(vj.javaVersion.component) ? vj.javaVersion.component : 'jre-legacy'
    fs.mkdirSync(dir, { recursive: true })
    const jar = path.join(dir, 'server.jar')
    let done = 0
    await this._file(dl.url, jar, { sha1: dl.sha1, size: dl.size, max: this.limits.SERVER_BYTES, signal, onBytes: (n) => { done += n; onProgress?.({ step: 'server', pct: 5 + Math.round((done / dl.size) * 40) }) } })
    return { version, jar, major, component, bytes: dl.size }
  }

  /**
   * Si hace falta, baja el Java de Mojang para ese componente a `runtimeDir/<componente>`. Devuelve null si ya hay uno que sirve.
   * @param {{component:string, major:number, runtimeDir:string, have:()=>Promise<any>, onProgress?:Function, signal?:AbortSignal, platform?:string, arch?:string, verify?:(file:string)=>Promise<number|null>}} o
   * @returns {Promise<{file:string}|null>}
   */
  async ensureJava({ component, major, runtimeDir, have, onProgress, signal, platform = process.platform, arch = process.arch, verify }) {
    if (!COMPONENT.test(component || '')) fail('Componente de Java no válido.')
    if (await have?.()) return null
    const key = runtimeKey(platform, arch)
    if (!key) fail('Mojang no publica Java para este sistema: instálalo tú (OpenJDK ' + major + ' o más nuevo) y vuelve a intentarlo.')
    onProgress?.({ step: 'java-meta', pct: 46 })
    const idx = await this._json(this.meta + RUNTIMES, { signal })
    const lst = idx?.[key]?.[component]
    const m = Array.isArray(lst) ? lst[0]?.manifest : null
    if (!m || typeof m.url !== 'string' || !/^[0-9a-f]{40}$/.test(m.sha1 || '')) fail('Mojang no tiene Java para este sistema y esta versión de Minecraft: instálalo tú (OpenJDK ' + major + ' o más nuevo).')
    const man = await this._json(m.url, { sha1: m.sha1, signal })
    const files = man?.files && typeof man.files === 'object' ? Object.entries(man.files) : []
    if (!files.length || files.length > this.limits.RUNTIME_FILES * 3) fail('La lista de archivos de Java no es válida.')
    const root = path.join(runtimeDir, component)
    const tmp = root + '.nuevo'
    fs.rmSync(tmp, { recursive: true, force: true })
    const jobs = []
    let total = 0
    for (const [rel0, f] of files) {
      const rel = safeRel(rel0)
      if (!rel || !f || typeof f !== 'object') continue // enlaces y nombres raros: no se tocan
      if (f.type === 'directory') { fs.mkdirSync(path.join(tmp, ...rel.split('/')), { recursive: true }); continue }
      if (f.type !== 'file') continue
      const raw = f.downloads?.raw
      if (!raw || typeof raw.url !== 'string' || !/^[0-9a-f]{40}$/.test(raw.sha1 || '') || !Number.isInteger(raw.size) || raw.size < 0 || raw.size > this.limits.FILE_BYTES) fail('La lista de archivos de Java no es válida.')
      total += raw.size
      if (total > this.limits.RUNTIME_BYTES) fail('Java es más grande de lo esperado.')
      jobs.push({ rel, raw, exec: f.executable === true })
    }
    if (jobs.length > this.limits.RUNTIME_FILES) fail('Java tiene demasiados archivos.')
    let done = 0
    let next = 0
    const dest = (rel) => {
      const abs = path.join(tmp, ...rel.split('/'))
      const r = path.relative(tmp, abs)
      if (r.startsWith('..') || path.isAbsolute(r)) fail('Nombre de archivo no permitido.')
      return abs
    }
    try {
      const worker = async () => {
        while (next < jobs.length) {
          const j = jobs[next++]
          await this._file(j.raw.url, dest(j.rel), { sha1: j.raw.sha1, size: j.raw.size, max: this.limits.FILE_BYTES, signal, mode: j.exec ? 0o755 : 0o644, onBytes: (n) => { done += n; onProgress?.({ step: 'java', pct: 48 + Math.round((done / Math.max(1, total)) * 50) }) } })
        }
      }
      await Promise.all(Array.from({ length: Math.min(this.limits.CONCURRENCY, jobs.length) }, worker))
      const exe = path.join(tmp, 'bin', platform === 'win32' ? 'java.exe' : 'java')
      if (!fs.existsSync(exe)) fail('Java se ha descargado sin su programa principal.')
      fs.rmSync(root, { recursive: true, force: true })
      fs.renameSync(tmp, root)
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw e
    }
    const file = path.join(root, 'bin', platform === 'win32' ? 'java.exe' : 'java')
    if (verify) { const got = await verify(file); if (!got || got < major) fail('El Java descargado no arranca en este equipo: instálalo tú (OpenJDK ' + major + ' o más nuevo).') }
    onProgress?.({ step: 'java', pct: 99 })
    return { file }
  }
}

module.exports = { Installer, InstallError, HOSTS, LIMITS, runtimeKey, safeRel }
