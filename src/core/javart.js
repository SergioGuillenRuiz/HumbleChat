'use strict'
// Java para los servidores de juego (sin Electron). Primero se busca uno que ya sirva (el propio de Pchat, `JAVA_HOME`, el del sistema) y, si
// no lo hay, se baja el oficial de Eclipse Temurin (Adoptium) —con su huella sha256— a la carpeta de datos de Pchat. Nada se instala en el
// sistema: es una carpeta que se puede borrar.
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { download, fetchJson } = require('./download')

const ALLOW = ['api.adoptium.net', 'github.com', '*.githubusercontent.com']
const exe = (platform) => (platform === 'win32' ? 'java.exe' : 'java')

/** Versión principal de la salida de `java -version` (8, 11, 17, 21…); null si no se entiende. */
function parseJavaMajor(text) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(String(text || ''))
  if (!m) return null
  const a = Number(m[1])
  return a === 1 ? Number(m[2]) || null : a // «1.8.0_402» es Java 8
}

/** Pregunta a un ejecutable de Java qué versión es (null si no es Java o no arranca). */
function probeJava(file, { run = execFile, timeoutMs = 8000, env } = {}) {
  return new Promise((resolve) => {
    try {
      // con el MISMO entorno con el que luego se lanzará el servidor: si «java» se busca por el PATH, tiene que servir el mismo PATH
      run(file, ['-version'], { timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
        const major = parseJavaMajor(`${stderr || ''}\n${stdout || ''}`)
        resolve(err && !major ? null : major)
      })
    } catch { resolve(null) }
  })
}

/** El `bin/java` dentro de una carpeta de runtime (el archivo de Temurin trae una carpeta intermedia con el nombre de la versión). */
function findJavaIn(dir, platform = process.platform) {
  const direct = path.join(dir, 'bin', exe(platform))
  if (fs.existsSync(direct)) return direct
  let names = []
  try { names = fs.readdirSync(dir) } catch { return null }
  for (const n of names) {
    const p = path.join(dir, n, 'bin', exe(platform))
    if (fs.existsSync(p)) return p
    const mac = path.join(dir, n, 'Contents', 'Home', 'bin', exe(platform))
    if (fs.existsSync(mac)) return mac
  }
  return null
}

/**
 * Busca un Java que sirva para `major` (o más nuevo). Orden: el que fija el entorno (solo pruebas), el de Pchat con ESA versión, `JAVA_HOME`, `java` del PATH.
 * @returns {Promise<{file:string, major:number, source:string}|null>}
 */
async function findJava(major, { runtimesDir, env = process.env, platform = process.platform, probe = (f) => probeJava(f, { env }) } = {}) {
  const cands = []
  if (env.HUMBLECHAT_JAVA) cands.push({ file: env.HUMBLECHAT_JAVA, source: 'env' })
  if (runtimesDir) { const f = findJavaIn(path.join(runtimesDir, `jre-${major}`), platform); if (f) cands.push({ file: f, source: 'pchat' }) }
  if (env.JAVA_HOME) cands.push({ file: path.join(env.JAVA_HOME, 'bin', exe(platform)), source: 'JAVA_HOME' })
  cands.push({ file: exe(platform), source: 'PATH' })
  for (const c of cands) {
    const got = await probe(c.file)
    if (got && got >= major) return { file: c.file, major: got, source: c.source }
  }
  return null
}

const OS = { linux: 'linux', win32: 'windows', darwin: 'mac' }
const ARCH = { x64: 'x64', arm64: 'aarch64' }

/** Qué descargar de Adoptium para esta máquina y esta versión de Java. Lanza si no hay. */
async function adoptiumAsset(major, { platform = process.platform, arch = process.arch, getJson = fetchJson, signal } = {}) {
  const os = OS[platform]
  const ar = ARCH[arch]
  if (!os || !ar) throw new Error(`Este equipo (${platform} ${arch}) no tiene Java oficial para descargar automáticamente: instálalo tú.`)
  const url = `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${ar}&image_type=jre&os=${os}&vendor=eclipse`
  const list = await getJson(url, { allowHost: ALLOW, signal })
  const pkg = Array.isArray(list) ? list.map((x) => x?.binary?.package).find((p) => p && typeof p.link === 'string' && /^[0-9a-f]{64}$/i.test(p.checksum || '') && /\.(tar\.gz|zip)$/.test(p.name || '')) : null
  if (!pkg) throw new Error(`No hay un Java ${major} oficial para este equipo.`)
  return { link: pkg.link, sha256: pkg.checksum.toLowerCase(), name: pkg.name, size: Number(pkg.size) || 0 }
}

/** Extrae un .tar.gz o .zip con `tar` (en Windows 10+ y Linux viene con el sistema). */
function extract(archive, dir, { run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dir, { recursive: true })
    run('tar', ['-xf', archive, '-C', dir], { timeout: 5 * 60_000, windowsHide: true }, (err, _o, stderr) => {
      if (err) reject(new Error('No se pudo descomprimir Java: ' + String(stderr || err.message).slice(0, 200)))
      else resolve()
    })
  })
}

/**
 * Deja un Java listo para `major` y devuelve su ruta. Si ya hay uno que sirva, no descarga nada.
 * @param {number} major
 * @param {{runtimesDir:string, onStep?:(s:{step:string, done?:number, total?:number})=>void, signal?:AbortSignal, platform?:string, arch?:string, env?:object, probe?:Function, getJson?:Function, dl?:Function, untar?:Function}} o
 */
async function ensureJava(major, o) {
  const have = await findJava(major, o)
  if (have) return have
  const platform = o.platform || process.platform
  const dl = o.dl || download
  const untar = o.untar || extract
  const asset = await adoptiumAsset(major, { platform, arch: o.arch, getJson: o.getJson, signal: o.signal })
  const target = path.join(o.runtimesDir, `jre-${major}`)
  const tmpDir = `${target}.tmp`
  const archive = path.join(o.runtimesDir, asset.name)
  await fs.promises.rm(tmpDir, { recursive: true, force: true })
  await dl(asset.link, archive, { allowHost: ALLOW, sha256: asset.sha256, size: asset.size || undefined, signal: o.signal, maxBytes: 400 * 1024 * 1024, onProgress: (done, total) => o.onStep?.({ step: 'java', done, total }) })
  o.onStep?.({ step: 'java-unpack' })
  try {
    await untar(archive, tmpDir)
    const f = findJavaIn(tmpDir, platform)
    if (!f) throw new Error('El Java descargado no trae el programa esperado.')
    await fs.promises.rm(target, { recursive: true, force: true })
    await fs.promises.rename(tmpDir, target)
  } finally {
    await fs.promises.rm(archive, { force: true }).catch(() => {})
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
  const file = findJavaIn(target, platform)
  const got = file && await (o.probe || ((f) => probeJava(f, { env: o.env })))(file)
  if (!file || !got || got < major) throw new Error('El Java descargado no arranca en este equipo.')
  return { file, major: got, source: 'download' }
}

module.exports = { parseJavaMajor, probeJava, findJava, findJavaIn, adoptiumAsset, extract, ensureJava, ALLOW }
