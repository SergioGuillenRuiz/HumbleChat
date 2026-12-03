'use strict'
// Qué hay dentro de la carpeta de un servidor de juego y cómo se lanza. Sin red y sin Electron: Pchat NO descarga nada. La persona trae su
// servidor (el `server.jar` de Minecraft, el `.exe` de Terraria, un `start.sh`…) y aquí se averigua, mirando los nombres de los archivos, qué
// juego parece, qué archivo lo arranca y qué puerto usa; la persona lo confirma (o lo corrige) y `buildLaunch` arma la orden.
//
// SEGURIDAD: lo único que se ejecuta es un archivo que la persona eligió en el diálogo del SISTEMA (lo abre el proceso principal; la interfaz
// solo recibe nombres relativos) más los argumentos que ella escribió, y esos se confirman con la ventana propia de Pchat (gamemain.js). Todo
// se lanza SIN shell (salvo los .bat/.cmd de Windows, que no se pueden lanzar de otra forma) y con la carpeta del servidor como directorio.
const fs = require('fs')
const path = require('path')
const { GAMES } = require('./gamecatalog')

const MAX_SCAN = 600
const MAX_DEPTH = 2
const SKIP_DIRS = /^(world.*|saves?|logs?|libraries|mods|plugins|cache|crash-reports|\.git|node_modules|runtime|jre.*|backups?|config|data|natives|versions|datapacks|resourcepacks)$/i
const NOISE = /(unins|install|setup|redist|crash|updat|dxsetup|dotnet)/i

const KINDS = Object.freeze(['jar', 'script', 'exe'])

/** Nombres de los archivos que hay dentro de un .jar/.zip (solo se lee su índice, no se descomprime nada); null si no es un zip legible. */
function zipNames(file, { max = 20000 } = {}) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    if (size < 22) return null
    const tailLen = Math.min(size, 65557)
    const tail = Buffer.alloc(tailLen)
    fs.readSync(fd, tail, 0, tailLen, size - tailLen)
    const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (e < 0 || e + 22 > tail.length) return null
    const total = tail.readUInt16LE(e + 10)
    const cdSize = tail.readUInt32LE(e + 12)
    const cdOff = tail.readUInt32LE(e + 16)
    if (cdSize > 8 * 1024 * 1024 || cdOff + cdSize > size) return null
    const cd = Buffer.alloc(cdSize)
    fs.readSync(fd, cd, 0, cdSize, cdOff)
    const names = []
    let o = 0
    for (let i = 0; i < Math.min(total, max); i++) {
      if (o + 46 > cd.length || cd.readUInt32LE(o) !== 0x02014b50) break
      const n = cd.readUInt16LE(o + 28); const m = cd.readUInt16LE(o + 30); const k = cd.readUInt16LE(o + 32)
      names.push(cd.toString('utf8', o + 46, o + 46 + n))
      o += 46 + n + m + k
    }
    return names
  } catch { return null } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
}

const MC_JAR = /^(net\/minecraft\/(bundler|server)\/|io\/papermc\/|org\/bukkit\/|net\/fabricmc\/|net\/minecraftforge\/|net\/neoforged\/|cpw\/mods\/|com\/mojang\/)/

/** ¿Este .jar es un servidor de Minecraft (oficial, Paper, Fabric, Forge…)? */
function isMinecraftJar(file) {
  const names = zipNames(file)
  return !!names && names.some((n) => MC_JAR.test(n))
}

/** Mira la carpeta (dos niveles como mucho, sin seguir enlaces) y devuelve los archivos que podrían arrancar un servidor. */
function scan(dir) {
  const out = []
  const queue = [{ abs: dir, rel: '', depth: 0 }]
  while (queue.length && out.length < MAX_SCAN) {
    const cur = queue.shift()
    let ents = []
    try { ents = fs.readdirSync(cur.abs, { withFileTypes: true }) } catch { continue }
    for (const e of ents.slice(0, 300)) {
      const abs = path.join(cur.abs, e.name)
      const rel = cur.rel ? `${cur.rel}/${e.name}` : e.name
      if (e.isDirectory()) { if (cur.depth < MAX_DEPTH && !SKIP_DIRS.test(e.name)) queue.push({ abs, rel, depth: cur.depth + 1 }); continue }
      if (!e.isFile()) continue
      let st = null
      try { st = fs.statSync(abs) } catch { continue }
      out.push({ abs, rel, name: e.name, depth: cur.depth, mode: st.mode, size: st.size })
      if (out.length >= MAX_SCAN) break
    }
  }
  return out
}

/** ¿Qué tipo de programa es este archivo en esta plataforma? (null = no sirve para arrancar nada) */
function classify(name, mode, platform) {
  const l = name.toLowerCase()
  if (l.endsWith('.jar')) return 'jar'
  if (platform === 'win32') {
    if (l.endsWith('.exe')) return 'exe'
    if (l.endsWith('.bat') || l.endsWith('.cmd')) return 'script'
    return null
  }
  if (l.endsWith('.sh')) return 'script'
  if ((mode & 0o111) && (!/\.[a-z0-9]{1,6}$/i.test(name) || /\.(x86_64|x64|bin|run)$/i.test(l))) return 'exe'
  return null
}

/** Qué juego del catálogo delatan estos nombres de archivo (null si ninguno). */
function guessGame(files, dir) {
  for (const g of GAMES) if (g.files && files.some((f) => g.files.some((re) => re.test(f.name)))) return g
  const mc = GAMES.find((g) => g.id === 'minecraft')
  if (files.some((f) => /^(eula\.txt|server\.properties)$/i.test(f.name) && f.depth === 0)) return mc
  for (const f of files) if (f.depth === 0 && /\.jar$/i.test(f.name) && isMinecraftJar(path.join(dir, f.name))) return mc
  return null
}

/** `eula.txt` ya aceptado en esta carpeta, y lo que dice `server.properties` (puerto, jugadores, cuentas no premium). */
function readMinecraftFiles(dir) {
  const out = { eula: false, port: null, maxPlayers: null, offline: null }
  try { out.eula = /^\s*eula\s*=\s*true\s*$/im.test(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8').slice(0, 4096)) } catch {}
  try {
    const t = fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').slice(0, 65536)
    const get = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(t)?.[1]?.trim()
    const p = Number(get('server-port')); if (Number.isInteger(p) && p >= 1024 && p <= 65535) out.port = p
    const mp = Number(get('max-players')); if (Number.isInteger(mp) && mp >= 1 && mp <= 100) out.maxPlayers = mp
    const om = get('online-mode'); if (om === 'false') out.offline = true; else if (om === 'true') out.offline = false
  } catch {}
  return out
}

/**
 * Analiza la carpeta de un servidor.
 * @param {string} dir carpeta (ya elegida por la persona)
 * @param {{platform?:string, fake?:boolean}} [o] `fake`: solo pruebas (HUMBLECHAT_FAKE_GAME)
 * @returns {{dir:string, folder:string, game:null|typeof GAMES[number], candidates:Array<{rel:string, abs:string, kind:string, score:number}>, mc:null|{eula:boolean,port:number|null,maxPlayers:number|null,offline:boolean|null}}}
 */
function analyze(dir, { platform = process.platform } = {}) {
  const abs = path.resolve(String(dir))
  const st = fs.statSync(abs) // lanza si no existe
  if (!st.isDirectory()) throw new Error('Eso no es una carpeta.')
  const files = scan(abs)
  const game = guessGame(files, abs)
  const cands = []
  for (const f of files) {
    const kind = classify(f.name, f.mode, platform)
    if (!kind || (NOISE.test(f.name) && !/server/i.test(f.name))) continue
    if (/installer/i.test(f.name)) continue
    let score = 0
    if (game?.files?.some((re) => re.test(f.name))) score += 80
    if (/^server\.jar$/i.test(f.name)) score += 60
    if (/(server|dedicated|srv)/i.test(f.name)) score += 30
    if (/^(start|run|launch|boot)/i.test(f.name)) score += 25
    if (kind === 'jar' && game?.id === 'minecraft' && f.depth === 0) score += 10
    score += kind === 'script' ? 8 : kind === 'exe' ? 5 : 0
    score -= f.depth * 10
    cands.push({ rel: f.rel, abs: f.abs, kind, score })
  }
  cands.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
  return { dir: abs, folder: path.basename(abs), game, candidates: cands.slice(0, 8), mc: game?.id === 'minecraft' ? readMinecraftFiles(abs) : null }
}

/** Trocea una línea de argumentos como lo haría una persona (comillas simples o dobles); lanza si algo no cuadra. */
function splitArgs(text, { max = 40, maxLen = 200 } = {}) {
  const s = String(text ?? '').trim()
  if (!s) return []
  if (s.length > 800 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) throw new Error('Los argumentos no son válidos.')
  const out = []
  let cur = ''
  let q = null
  let has = false
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch } else if (ch === '"' || ch === '\'') { q = ch; has = true } else if (/\s/.test(ch)) { if (cur || has) { out.push(cur); cur = ''; has = false } } else cur += ch
  }
  if (q) throw new Error('Falta cerrar unas comillas en los argumentos.')
  if (cur || has) out.push(cur)
  if (out.length > max || out.some((a) => a.length > maxLen)) throw new Error('Demasiados argumentos o demasiado largos.')
  return out
}

/** Una orden lista para `spawn`: nada de shell salvo los .bat/.cmd de Windows (`verbatim`). */
function buildLaunch(rec, { java = null, platform = process.platform, env = process.env } = {}) {
  const cwd = rec.dir
  const extra = Array.isArray(rec.args) ? rec.args : []
  if (rec.kind === 'jar') {
    if (!java) throw new Error('NO_JAVA')
    const ram = Math.max(512, Math.min(65536, Math.round(rec.ramMb || 2048)))
    return { cmd: java, args: [`-Xms${Math.min(ram, 1024)}M`, `-Xmx${ram}M`, '-jar', rec.file, ...(rec.game === 'minecraft' ? ['nogui'] : []), ...extra], cwd }
  }
  if (rec.kind === 'script') {
    if (platform === 'win32') {
      const q = (a) => `"${String(a).replace(/"/g, '')}"`
      return { cmd: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${[q(rec.file), ...extra.map(q)].join(' ')}"`], cwd, verbatim: true }
    }
    return { cmd: '/bin/sh', args: [rec.file, ...extra], cwd }
  }
  if (rec.kind === 'exe') return { cmd: rec.file, args: extra, cwd }
  throw new Error('Ese servidor no se sabe arrancar.')
}

/** La orden tal y como se la enseñamos a la persona al confirmarla. */
function commandLine(rec, { java = 'java' } = {}) {
  const a = Array.isArray(rec.args) ? rec.args : []
  const q = (s) => (/[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)
  const base = rec.kind === 'jar' ? [java, '-jar', rec.file] : [rec.file]
  return [...base, ...a].map(q).join(' ')
}

module.exports = { KINDS, analyze, scan, classify, guessGame, isMinecraftJar, zipNames, readMinecraftFiles, splitArgs, buildLaunch, commandLine }
