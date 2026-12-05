'use strict'
// Alojamiento rotativo — el MUNDO: qué lo forma (manifiesto), qué le falta a una copia (diferencias) y cómo se aplica una versión recibida
// con seguridad. Sin red y sin Electron: el transporte vive en hostrot.js.
//
// REGLAS DE SEGURIDAD (no las aflojes): lo que llega lo manda otro miembro y se escribe en la carpeta del servidor de esta persona, que es
// justo donde están los archivos con los que se arranca. Por eso:
//  (1) solo se reparten los juegos con plantilla (Minecraft, Terraria, Factorio): se sabe qué es «la partida» y qué es el programa;
//  (2) cada ruta recibida pasa por `cleanPath` (relativa, sin «..», sin ocultos, sin nombres reservados de Windows, sin enlaces) y se
//      rechaza todo lo que parezca un programa o un guion (`BAD_EXT`), un nivel superior que no sea de la partida (`topAllowed`) y
//      cualquier ruta que coincida con el archivo con el que se arranca el servidor;
//  (3) se escribe SIEMPRE un archivo normal con permisos fijos (nada de bits de ejecución, nunca enlaces) y antes de escribir se mira cada
//      carpeta del camino con `lstat`: si hay un enlace en medio, se aborta;
//  (4) todo lo recibido se queda en `.pchat-sync/` hasta que está COMPLETO y comprobado (tamaño y sha256 de cada archivo y del conjunto)
//      y solo entonces se pasa a su sitio, con el servidor apagado y una copia «previa» hecha antes;
//  (5) topes de archivos, de bytes y de tamaño por archivo (`LIMITS`).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const saves = require('./gamesaves')

const LIMITS = Object.freeze({ MAX_FILES: 20_000, MAX_BYTES: 8 * 1024 ** 3, FILE_MAX: 4 * 1024 ** 3, PAGE: 200, MAX_PAGES: 100, PATH_MAX: 300, PART_MAX: 100, DEPTH_MAX: 12, FREE_MIN: 200 * 1024 ** 2 })
const ROT_GAMES = Object.freeze(['minecraft', 'terraria', 'factorio'])
const STAGE = '.pchat-sync'
const HEX64 = /^[0-9a-f]{64}$/

// Cualquier cosa que un sistema ejecute, interprete o instale. Una partida nunca los lleva.
const BAD_EXT = /\.(exe|dll|so(\.\d+)*|dylib|msi|bat|cmd|com|scr|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|lnk|sh|bash|zsh|fish|py|pl|rb|php|jar|class|apk|app|desktop|scf|url|hta|reg|cpl|jnlp|dmg|pkg|deb|rpm|appimage|bin|run|elf|ko|sys|drv)$/i
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const BAD_CHARS = /[\u0000-\u001f\u007f\\:*?"<>|‪-‮⁦-⁩]/
const DENY_TOP = /^(libraries|versions|plugins|mods|runtime|cache|caches|logs?|crash-reports|backups?|node_modules|steamapps|\.pchat-.*)$/i
const MC_FILES = new Set(['server.properties', 'whitelist.json', 'ops.json', 'banned-players.json', 'banned-ips.json'])

class SyncError extends Error {}

/** Los juegos que se pueden repartir. */
const supported = (game) => ROT_GAMES.includes(game)

/** ¿Este primer nivel (carpeta o archivo) forma parte de la partida de ese juego? */
function topAllowed(game, name, isDir) {
  if (DENY_TOP.test(name)) return false
  if (game === 'minecraft') return isDir ? /^[A-Za-z0-9 _.-]{1,64}$/.test(name) : MC_FILES.has(name)
  const pf = saves.PROFILES[game]
  if (!pf) return false
  return isDir ? pf.dirs.some((re) => re.test(name)) : pf.files.some((re) => re.test(name))
}

/**
 * Una ruta de un archivo de la partida, ya limpia (o null si no vale). `launchRel` = el archivo con el que se arranca el servidor (relativo a la
 * carpeta): nunca se acepta sobre él ni dentro de él.
 */
function cleanPath(game, p, { launchRel = '' } = {}) {
  if (!supported(game) || typeof p !== 'string' || !p || p.length > LIMITS.PATH_MAX || p.startsWith('/') || p.endsWith('/')) return null
  const parts = p.split('/')
  if (parts.length > LIMITS.DEPTH_MAX) return null
  for (const x of parts) {
    if (!x || x === '.' || x === '..' || x.length > LIMITS.PART_MAX || BAD_CHARS.test(x) || x.startsWith('.') || /[. ]$/.test(x) || RESERVED.test(x)) return null
  }
  if (!topAllowed(game, parts[0], parts.length > 1)) return null
  if (BAD_EXT.test(p)) return null
  const l = String(launchRel || '').replace(/\\/g, '/').toLowerCase()
  if (l && (p.toLowerCase() === l || p.toLowerCase().startsWith(l + '/'))) return null
  return p
}

/** El hash del conjunto: depende de qué archivos hay, de su tamaño y de su contenido, no de en qué orden se contaron. */
function wvOf(files) {
  const h = crypto.createHash('sha256')
  for (const f of [...files].sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0))) h.update(`${f.p}\0${f.s}\0${f.h}\n`)
  return h.digest('hex')
}

/**
 * Valida un manifiesto que llega de fuera (estricto: claves exactas, rutas limpias, sin repetidos ni mayúsculas/minúsculas que choquen, topes).
 * @returns {{files:Array<{p:string,s:number,h:string}>, total:number, wv:string}|null}
 */
function cleanManifest(game, m, { launchRel = '', limits = LIMITS } = {}) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.files) || m.files.length > limits.MAX_FILES) return null
  const seen = new Set()
  const files = []
  let total = 0
  for (const f of m.files) {
    if (!f || typeof f !== 'object' || Object.keys(f).length !== 3 || !('p' in f) || !('s' in f) || !('h' in f)) return null
    const p = cleanPath(game, f.p, { launchRel })
    if (!p || !Number.isInteger(f.s) || f.s < 0 || f.s > limits.FILE_MAX || typeof f.h !== 'string' || !HEX64.test(f.h)) return null
    const k = p.toLowerCase()
    if (seen.has(k)) return null
    seen.add(k)
    total += f.s
    if (total > limits.MAX_BYTES) return null
    files.push({ p, s: f.s, h: f.h })
  }
  if (typeof m.wv !== 'string' || !HEX64.test(m.wv) || wvOf(files) !== m.wv) return null
  return { files, total, wv: m.wv }
}

const sha256File = (abs) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256')
  fs.createReadStream(abs).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')))
})

/**
 * El manifiesto de la partida de un servidor, tal como está AHORA en `root`. `cache` (Map ruta → {s, m, h}) evita volver a leer lo que no ha cambiado
 * (mismo tamaño y misma fecha de modificación).
 */
async function buildManifest(root, game, { cache = new Map(), limits = LIMITS, launchRel = '' } = {}) {
  if (!supported(game)) throw new SyncError('Este juego todavía no se puede repartir entre varias personas.')
  const plan = await saves.savePlan(root, game, { maxBytes: limits.MAX_BYTES, maxFiles: limits.MAX_FILES })
  if (plan.tooBig) throw new SyncError('El mundo es demasiado grande para repartirlo.')
  const files = []
  const seen = new Set()
  for (const e of plan.entries) {
    if (e.dir) continue
    const p = cleanPath(game, e.rel, { launchRel })
    if (!p) continue // lo que no es de la partida (o no vale) no se reparte
    seen.add(p)
    const c = cache.get(p)
    let h
    if (c && c.s === e.size && c.m === Math.round(e.mtimeMs)) h = c.h
    else {
      h = await sha256File(e.abs)
      cache.set(p, { s: e.size, m: Math.round(e.mtimeMs), h })
    }
    files.push({ p, s: e.size, h })
  }
  for (const k of [...cache.keys()]) if (!seen.has(k)) cache.delete(k)
  return { files, total: files.reduce((a, f) => a + f.s, 0), wv: wvOf(files) }
}

/** Qué hay que traer (falta o es distinto) y qué hay que quitar (ya no existe) para que `local` quede igual que `remote`. */
function diff(local, remote) {
  const mine = new Map(local.files.map((f) => [f.p, f]))
  const theirs = new Set(remote.files.map((f) => f.p))
  const get = remote.files.filter((f) => { const x = mine.get(f.p); return !x || x.h !== f.h || x.s !== f.s })
  const del = local.files.filter((f) => !theirs.has(f.p)).map((f) => f.p)
  return { get, del, bytes: get.reduce((a, f) => a + f.s, 0) }
}

/** Parte un manifiesto en páginas para mandarlo en mensajes pequeños. */
function pages(manifest, size = LIMITS.PAGE) {
  const out = []
  for (let i = 0; i < manifest.files.length; i += size) out.push(manifest.files.slice(i, i + size))
  return out.length ? out : [[]]
}

// ───────────── Escribir con seguridad ─────────────

/**
 * La ruta absoluta de un archivo DENTRO de `root` que aún puede no existir, mirando cada carpeta del camino: si alguna es un enlace (o un archivo
 * donde debería haber una carpeta) se aborta. Es lo que impide que un enlace dentro de la carpeta saque lo recibido fuera de ella.
 */
function safeDest(root, rel) {
  const parts = rel.split('/')
  let cur
  try { cur = fs.realpathSync(root) } catch { throw new SyncError('La carpeta del servidor ya no está.') }
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i])
    let st = null
    try { st = fs.lstatSync(cur) } catch (e) { if (e.code !== 'ENOENT') throw new SyncError('No se puede abrir la carpeta del servidor.') }
    if (!st) continue
    if (st.isSymbolicLink()) throw new SyncError('Hay un enlace en la carpeta del servidor y no se sigue.')
    if (i < parts.length - 1 && !st.isDirectory()) throw new SyncError('Hay un archivo donde debería haber una carpeta.')
    if (i === parts.length - 1 && st.isDirectory()) throw new SyncError('Hay una carpeta donde debería haber un archivo.')
  }
  return cur
}

/** El nombre de un archivo en la carpeta temporal (no depende de la ruta: así no hay nada que validar ahí). */
const stageName = (rel) => crypto.createHash('sha256').update(rel).digest('hex').slice(0, 40)

function stageDir(root, wv) { return path.join(root, STAGE, String(wv).slice(0, 16)) }

/** Borra lo que quedó a medias de sincronizaciones anteriores (menos `keep`, la que está en marcha). */
function cleanStage(root, keep = null) {
  const base = path.join(root, STAGE)
  let list = []
  try { list = fs.readdirSync(base) } catch { return }
  for (const n of list) if (n !== keep) try { fs.rmSync(path.join(base, n), { recursive: true, force: true }) } catch {}
  if (!keep) try { fs.rmdirSync(base) } catch {}
}

/** ¿Hay sitio para esto (con un margen)? */
function enoughSpace(dir, bytes, { margin = LIMITS.FREE_MIN } = {}) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize >= bytes + margin } catch { return true }
}

/**
 * Pasa una versión recibida y COMPLETA (en `stage`) a la carpeta del servidor y quita lo que ya no está. El servidor tiene que estar apagado
 * (lo comprueba quien llama). Devuelve cuántos archivos se pusieron y cuántos se quitaron.
 * @param {{root:string, game:string, manifest:object, local:object, stage:string, launchRel?:string}} o
 */
function applyStage({ root, game, manifest, local, stage, launchRel = '' }) {
  const m = cleanManifest(game, manifest, { launchRel })
  if (!m) throw new SyncError('La versión recibida no es válida.')
  const d = diff(local, m)
  // 1) todo lo que hay que poner debe estar y medir lo que dice (no se empieza a tocar nada si falta algo)
  for (const f of d.get) {
    let st
    try { st = fs.lstatSync(path.join(stage, stageName(f.p))) } catch { throw new SyncError('Falta parte de lo recibido.') }
    if (!st.isFile() || st.size !== f.s) throw new SyncError('Lo recibido no cuadra.')
  }
  // 2) las rutas de destino, antes de mover nada
  const dests = d.get.map((f) => ({ f, abs: safeDest(root, f.p) }))
  const gone = d.del.map((p) => ({ p, abs: safeDest(root, p) }))
  // 3) mover
  let put = 0; let removed = 0
  for (const { f, abs } of dests) {
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const from = path.join(stage, stageName(f.p))
    try { fs.chmodSync(from, 0o644) } catch {}
    try { fs.renameSync(from, abs) } catch { fs.copyFileSync(from, abs); fs.rmSync(from, { force: true }) }
    put++
  }
  for (const { p, abs } of gone) {
    try { if (fs.lstatSync(abs).isFile()) { fs.rmSync(abs, { force: true }); removed++ } } catch {}
    // quita las carpetas que se quedaron vacías (sin salir de la partida)
    let dir = path.dirname(abs)
    const top = path.join(fs.realpathSync(root), p.split('/')[0])
    while (dir.length > top.length) { try { fs.rmdirSync(dir) } catch { break } dir = path.dirname(dir) }
  }
  return { put, removed }
}

/** Copia la partida a `dest` (con clonado si el sistema de archivos lo sabe) para servirla sin que cambie mientras se manda. Devuelve su manifiesto. */
async function snapshotTo(root, game, dest, { cache = new Map(), limits = LIMITS, launchRel = '' } = {}) {
  const live = await buildManifest(root, game, { cache, limits, launchRel })
  if (!enoughSpace(path.dirname(dest), live.total)) throw new SyncError('No hay sitio en el disco para hacer la copia que se reparte.')
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(dest, { recursive: true })
  const files = []
  for (const f of live.files) {
    const src = safeDest(root, f.p)
    const to = path.join(dest, stageName(f.p))
    try { fs.copyFileSync(src, to, fs.constants.COPYFILE_FICLONE) } catch (e) { if (e.code === 'ENOENT') continue; throw e }
    const st = fs.statSync(to)
    // lo que se reparte es lo de la COPIA (el hash y el tamaño se miden ahí: la partida viva puede haber cambiado entre medias)
    files.push({ p: f.p, s: st.size, h: st.size === f.s && cache.get(f.p)?.h === f.h ? f.h : await sha256File(to) })
  }
  return { files, total: files.reduce((a, f) => a + f.s, 0), wv: wvOf(files), dir: dest }
}

module.exports = { LIMITS, ROT_GAMES, STAGE, SyncError, supported, topAllowed, cleanPath, cleanManifest, wvOf, buildManifest, diff, pages, safeDest, stageName, stageDir, cleanStage, enoughSpace, applyStage, snapshotTo, sha256File, BAD_EXT }
