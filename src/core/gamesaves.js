'use strict'
// Archivos de un servidor de juego: mirar la carpeta, leer un archivo de texto, encontrar los mundos y decidir QUÉ entra en una copia de
// seguridad. Sin Electron y sin red. Todo es de SOLO LECTURA y está acotado: la persona ve su propia carpeta, nada fuera de ella.
//
// Reglas (no las aflojes): (1) una ruta que llega de la interfaz es siempre RELATIVA a la carpeta del servidor y pasa por `safeJoin`
// (sin «..», sin rutas absolutas, sin barras invertidas, y se comprueba otra vez con `realpath` por si hay un enlace en medio);
// (2) los enlaces simbólicos NO se siguen ni se leen ni se copian; (3) todo recorrido tiene tope de entradas, de bytes y de tiempo.
const fs = require('fs')
const path = require('path')

const LIMITS = Object.freeze({ LIST_MAX: 400, TEXT_MAX: 256 * 1024, WALK_MAX: 200_000, SAVE_BYTES: 12 * 1024 ** 3, STAT_MS: 2500, STAT_ENTRIES: 30_000, FILE_MAX: 6 * 1024 ** 3 })

class PathError extends Error {}

/** Parte una ruta relativa de la interfaz en trozos limpios (o lanza). */
function relParts(rel) {
  if (rel == null || rel === '' || rel === '.') return []
  if (typeof rel !== 'string' || rel.length > 1024 || /[\u0000-\u001f\\:]/.test(rel) || rel.startsWith('/')) throw new PathError('Esa ruta no vale.')
  const parts = rel.split('/').filter((p) => p !== '')
  for (const p of parts) if (p === '.' || p === '..') throw new PathError('Esa ruta no vale.')
  return parts
}

/** Ruta absoluta DENTRO de `root` (sin seguir enlaces fuera de ella). */
function safeJoin(root, rel) {
  const parts = relParts(rel)
  const abs = path.join(root, ...parts)
  let realRoot
  try { realRoot = fs.realpathSync(root) } catch { throw new PathError('La carpeta del servidor ya no está.') }
  let real
  try { real = fs.realpathSync(abs) } catch (e) { throw new PathError(e.code === 'ENOENT' ? 'Ya no existe.' : 'No se puede abrir.') }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new PathError('Esa ruta se sale de la carpeta del servidor.')
  return { abs, real, parts }
}

const clipName = (s) => String(s).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, 120)

/**
 * Lo que hay en una carpeta del servidor (un nivel). Carpetas primero. Los enlaces salen marcados y no se pueden abrir.
 * @returns {Promise<{rel:string, up:string|null, entries:Array<{name:string, dir:boolean, size:number, mtime:number, link:boolean}>, more:boolean}>}
 */
async function listDir(root, rel, { max = LIMITS.LIST_MAX } = {}) {
  const { abs, parts } = safeJoin(root, rel)
  const st = await fs.promises.lstat(abs)
  if (!st.isDirectory()) throw new PathError('Eso no es una carpeta.')
  const names = await fs.promises.readdir(abs)
  const entries = []
  for (const name of names.slice(0, max * 3)) {
    try {
      const s = await fs.promises.lstat(path.join(abs, name))
      entries.push({ name: clipName(name), dir: s.isDirectory(), size: s.isFile() ? s.size : 0, mtime: Math.round(s.mtimeMs), link: s.isSymbolicLink() })
    } catch {}
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'es', { numeric: true, sensitivity: 'base' }) : a.dir ? -1 : 1))
  return { rel: parts.join('/'), up: parts.length ? parts.slice(0, -1).join('/') : null, entries: entries.slice(0, max), more: entries.length > max || names.length > max * 3 }
}

/** Lee un archivo de texto (hasta `max` bytes). Los binarios no se leen: solo se dice que lo son. */
async function readText(root, rel, { max = LIMITS.TEXT_MAX } = {}) {
  const { abs, parts } = safeJoin(root, rel)
  if (!parts.length) throw new PathError('Elige un archivo.')
  const st = await fs.promises.lstat(abs)
  if (st.isSymbolicLink()) throw new PathError('Los enlaces no se abren.')
  if (!st.isFile()) throw new PathError('Eso no es un archivo.')
  const fh = await fs.promises.open(abs, 'r')
  try {
    const buf = Buffer.alloc(Math.min(max, st.size))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const b = buf.subarray(0, bytesRead)
    if (b.subarray(0, 8192).includes(0)) return { rel: parts.join('/'), size: st.size, binary: true, text: '', truncated: false }
    return { rel: parts.join('/'), size: st.size, binary: false, text: b.toString('utf8'), truncated: st.size > bytesRead }
  } finally { await fh.close() }
}

/** Tamaño y número de archivos de una carpeta (sin seguir enlaces), con topes de entradas y de tiempo: si se pasa, `partial` = true. */
async function dirStats(abs, { entries = LIMITS.STAT_ENTRIES, ms = LIMITS.STAT_MS } = {}) {
  const t0 = Date.now()
  let size = 0; let files = 0; let seen = 0; let partial = false; let newest = 0
  const stack = [abs]
  while (stack.length) {
    const d = stack.pop()
    let list
    try { list = await fs.promises.readdir(d, { withFileTypes: true }) } catch { continue }
    for (const e of list) {
      if (++seen > entries || Date.now() - t0 > ms) { partial = true; stack.length = 0; break }
      if (e.isSymbolicLink()) continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile()) { try { const s = await fs.promises.stat(p); size += s.size; files++; if (s.mtimeMs > newest) newest = s.mtimeMs } catch {} }
    }
  }
  return { size, files, partial, newest: Math.round(newest) }
}

/** `level-name` de un server.properties de Minecraft (o «world»). */
function mcLevelName(dir) {
  try {
    const m = /^level-name=(.*)$/m.exec(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').slice(0, 65536))
    const n = (m?.[1] || '').trim()
    if (n && !/[\\/:\u0000-\u001f]/.test(n) && n !== '.' && n !== '..' && n.length <= 80) return n
  } catch {}
  return 'world'
}

// Juegos con plantilla propia: qué carpetas y archivos de primer nivel son «la partida» (lo demás de la carpeta es el programa del propio juego, que
// la persona ya tiene y que pesa gigas). Se copian ENTEROS, sin filtrar por extensión (los mapas de Factorio son .zip).
const PROFILES = Object.freeze({
  terraria: Object.freeze({ dirs: Object.freeze([/^Worlds$/i]), files: Object.freeze([/^serverconfig\.txt$/i, /^banlist\.txt$/i]) }),
  factorio: Object.freeze({ dirs: Object.freeze([/^saves$/i]), files: Object.freeze([/^server-(settings|adminlist|banlist|whitelist)\.json$/i]) })
})

/**
 * Los mundos (partidas guardadas) de un servidor. Minecraft: `level-name` y sus dimensiones (`_nether`, `_the_end`); cualquier otro juego:
 * las carpetas de primer nivel con pinta de partida (`Worlds`, `Saves`, `SaveGames`, `world*`, `save*`…).
 * @returns {Promise<Array<{rel:string, name:string, size:number, files:number, mtime:number, partial:boolean, main:boolean}>>}
 */
async function worlds(dir, game) {
  const out = []
  let tops = []
  try { tops = (await fs.promises.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name) } catch { return out }
  let pick
  if (game === 'minecraft') {
    const lvl = mcLevelName(dir)
    const set = new Set([lvl, lvl + '_nether', lvl + '_the_end'])
    pick = tops.filter((n) => set.has(n) || n === 'DIM-1' || n === 'DIM1').sort()
    // una carpeta con level.dat que no se llama como en server.properties también es un mundo
    for (const n of tops) if (!pick.includes(n) && fs.existsSync(path.join(dir, n, 'level.dat'))) pick.push(n)
  } else if (PROFILES[game]) pick = tops.filter((n) => PROFILES[game].dirs.some((re) => re.test(n)))
  else pick = tops.filter((n) => /^(worlds?|saves?|savegames?|saved|map|maps|storage|data|players)$/i.test(n) || /^world/i.test(n))
  for (const n of pick.slice(0, 12)) {
    const abs = path.join(dir, n)
    const st = await dirStats(abs)
    out.push({ rel: n, name: clipName(n), size: st.size, files: st.files, mtime: st.newest, partial: st.partial, main: game === 'minecraft' ? n === mcLevelName(dir) : out.length === 0 })
  }
  return out
}

// ───────────── Qué entra en una copia ─────────────
const SKIP_DIRS = /^(logs?|crash-reports|cache|caches|libraries|versions|backups?|\.git|node_modules|runtime|tmp|temp|\.pchat-.*|__pycache__|steamapps|\.cache)$/i
const SKIP_EXT = /\.(exe|dll|so|dylib|msi|jar|zip|7z|rar|tar|gz|tgz|iso|log|lock|pid|tmp|part)$/i
const MC_FILES = ['server.properties', 'whitelist.json', 'ops.json', 'banned-players.json', 'banned-ips.json']

/**
 * Lo que se guardaría hoy en una copia: archivos y carpetas con su tamaño. Minecraft: mundos y listas de jugadores. Resto de juegos:
 * todo menos programas, archivos comprimidos, registros y cachés.
 * @returns {Promise<{entries:Array<{rel:string, abs:string, dir:boolean, size:number, mode:number, mtimeMs:number}>, bytes:number, files:number, skipped:number, tooBig:boolean}>}
 */
async function savePlan(dir, game, { maxBytes = LIMITS.SAVE_BYTES, maxFiles = LIMITS.WALK_MAX } = {}) {
  const entries = []
  let bytes = 0; let files = 0; let skipped = 0; let tooBig = false
  const roots = []
  let tops = []
  try { tops = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return { entries, bytes, files, skipped, tooBig } }
  if (game === 'minecraft') {
    const w = (await worlds(dir, 'minecraft')).map((x) => x.rel)
    for (const e of tops) {
      if (e.isSymbolicLink()) { skipped++; continue }
      if (e.isDirectory() && w.includes(e.name)) roots.push(e.name)
      else if (e.isFile() && MC_FILES.includes(e.name)) roots.push(e.name)
    }
  } else if (PROFILES[game]) {
    const pf = PROFILES[game]
    for (const e of tops) {
      if (e.isSymbolicLink()) { skipped++; continue }
      if (e.isDirectory() ? pf.dirs.some((re) => re.test(e.name)) : (e.isFile() && pf.files.some((re) => re.test(e.name)))) roots.push(e.name)
    }
  } else {
    for (const e of tops) {
      if (e.isSymbolicLink()) { skipped++; continue }
      if (e.isDirectory() ? !SKIP_DIRS.test(e.name) : (e.isFile() && !SKIP_EXT.test(e.name))) roots.push(e.name)
      else skipped++
    }
  }
  const whole = game === 'minecraft' || !!PROFILES[game]
  const skipIt = (name, isDir) => !whole && (isDir ? SKIP_DIRS.test(name) : SKIP_EXT.test(name)) // los mundos de Minecraft (y las partidas de las plantillas) se copian enteros
  const walk = async (rel) => {
    if (tooBig) return
    const abs = path.join(dir, ...rel.split('/'))
    let st
    try { st = await fs.promises.lstat(abs) } catch { return }
    if (st.isSymbolicLink() || skipIt(path.basename(rel), st.isDirectory())) { skipped++; return }
    if (st.isDirectory()) {
      entries.push({ rel, abs, dir: true, size: 0, mode: 0o755, mtimeMs: st.mtimeMs })
      let list = []
      try { list = (await fs.promises.readdir(abs)).sort() } catch { return }
      for (const n of list) {
        if (/[\\:\u0000-\u001f]/.test(n)) { skipped++; continue }
        await walk(rel + '/' + n)
        if (tooBig) return
      }
    } else if (st.isFile()) {
      if (st.size > LIMITS.FILE_MAX) { skipped++; return }
      bytes += st.size; files++
      if (bytes > maxBytes || files > maxFiles) { tooBig = true; return }
      entries.push({ rel, abs, dir: false, size: st.size, mode: st.mode, mtimeMs: st.mtimeMs })
    }
  }
  for (const r of roots) { await walk(r); if (tooBig) break }
  return { entries, bytes, files, skipped, tooBig }
}

module.exports = { listDir, readText, worlds, dirStats, savePlan, safeJoin, relParts, mcLevelName, PathError, LIMITS, PROFILES }
