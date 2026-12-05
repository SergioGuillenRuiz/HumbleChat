'use strict'
// Factorio (el servidor «headless» oficial) como PLANTILLA local, sin Electron y SIN red. La persona trae su carpeta (la del juego, con `bin`,
// `data` y `saves`); aquí solo se hace lo propio de Factorio:
//  · asegurar `server-settings.json` (se parte del de ejemplo del juego si hace falta) y fijar que NO sale en la lista pública, ni en la red
//    local, y los jugadores máximos; el resto lo conserva tal cual,
//  · arrancarlo con `--start-server-load-latest --port N --server-settings server-settings.json` (sin un mapa guardado no hay con qué arrancar:
//    se dice qué hacer, Pchat no ejecuta nada más que lo que la persona eligió),
//  · entender su consola (quién entra y sale) y traducir las acciones de administración a sus órdenes.
//
// NO PROBADO CON EL SERVIDOR REAL (aquí no hay una copia del juego): los formatos salen de su documentación y de registros de servidores reales;
// las pruebas usan un servidor falso con esos mismos formatos.
const fs = require('fs')
const path = require('path')
const kit = require('./optkit')

const SETTINGS = 'server-settings.json'
const NAME = /^[A-Za-z0-9_.-]{1,60}$/

/** Una línea de la consola del servidor → qué ha pasado (null si no es nada que interese). */
function parseLine(line) {
  const s = String(line || '').trimEnd()
  // Las líneas de entrada y salida llevan fecha y hora delante; el chat lleva «[CHAT]» y por eso una frase escrita por un jugador no puede hacerse pasar por esto.
  let m = /^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d )?\[JOIN\] (\S{1,60}) joined the game$/.exec(s)
  if (m) return { e: 'join', name: m[1] }
  m = /^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d )?\[LEAVE\] (\S{1,60}) left the game$/.exec(s)
  if (m) return { e: 'leave', name: m[1] }
  if (/Hosting game at IP ADDR/.test(s)) return { e: 'ready' }
  return null
}

const hasSave = (dir) => {
  try { return fs.readdirSync(path.join(dir, 'saves')).some((n) => /\.zip$/i.test(n)) } catch { return false }
}

const OWN_START = /^--(start-server|start-server-load-latest|start-server-load-scenario|create|map-gen-settings)\b/

/** Antes de cada arranque: la configuración del servidor y que haya un mapa con el que arrancar. */
function before(rec, { dir }) {
  const own = Array.isArray(rec.args) ? rec.args : []
  if (!own.some((a) => OWN_START.test(a)) && !hasSave(dir)) {
    throw new Error('Factorio no tiene ningún mapa guardado en esta carpeta. Crea uno una vez (en el juego, o con «factorio --create saves/mapa.zip» en una terminal) y vuelve a encender.')
  }
  const file = path.join(dir, SETTINGS)
  let cur
  if (fs.existsSync(file)) cur = kit.readJson(file) // si no se entiende, falla en vez de pisarlo
  else {
    cur = {}
    try { cur = kit.readJson(path.join(dir, 'data', 'server-settings.example.json')) } catch {}
  }
  const vis = cur.visibility && typeof cur.visibility === 'object' ? cur.visibility : {}
  // Lo que Pchat fija SIEMPRE: un servidor privado, que solo se abre a la sala por el túnel (ni lista pública ni red local).
  cur.visibility = { ...vis, public: false, lan: false }
  cur.max_players = Math.max(0, Math.min(65535, Math.round(rec.maxPlayers) || 0))
  if (typeof cur.name !== 'string' || !cur.name || cur.name === 'Name of the game as it will appear in the game listing') cur.name = String(rec.name || 'Pchat').slice(0, 60)
  kit.writeJson(file, cur)
}

/** Argumentos que añade Pchat al arrancar (los que escriba la persona van DESPUÉS y mandan). */
function args(rec) {
  const own = Array.isArray(rec.args) ? rec.args : []
  const out = []
  if (!own.some((a) => OWN_START.test(a))) out.push('--start-server-load-latest')
  if (!own.includes('--port')) out.push('--port', String(rec.port))
  if (!own.includes('--server-settings')) out.push('--server-settings', SETTINGS)
  return out
}

// ───────────── Administración ─────────────
const OPTIONS = Object.freeze([
  { k: 'name', label: 'Nombre del servidor', t: 'text', def: '', max: 60 },
  { k: 'description', label: 'Descripción', t: 'text', def: '', max: 200 },
  { k: 'game_password', label: 'Contraseña', hint: 'Vacía = sin contraseña.', t: 'text', def: '', max: 40 },
  { k: 'allow_commands', label: 'Quién puede usar comandos', t: 'enum', def: 'admins-only', values: [['true', 'Todos'], ['admins-only', 'Solo administradores'], ['false', 'Nadie']] },
  { k: 'autosave_interval', label: 'Guardado automático (minutos)', t: 'int', def: 10, min: 1, max: 120 },
  { k: 'autosave_only_on_server', label: 'Solo guarda el servidor', hint: 'Los jugadores no guardan copias en su equipo.', t: 'bool', def: true },
  { k: 'afk_autokick_interval', label: 'Expulsar a quien esté inactivo (minutos)', hint: '0 = nunca.', t: 'int', def: 0, min: 0, max: 600 },
  { k: 'only_admins_can_pause_the_game', label: 'Solo los administradores pausan', t: 'bool', def: true },
  { k: 'require_user_verification', label: 'Pedir cuenta verificada de Factorio', hint: 'Quien entre tiene que haber iniciado sesión en factorio.com.', t: 'bool', def: true }
])

function readOptions(dir) {
  let cur = {}
  try { cur = kit.readJson(path.join(dir, SETTINGS)) } catch {}
  return kit.describe(OPTIONS, (k) => (cur[k] === undefined || cur[k] === null || typeof cur[k] === 'object' ? undefined : String(cur[k])))
}

/** Cambia opciones (solo las de la lista, con su tipo y rango, todo o nada) y conserva el resto del JSON; se aplican al reiniciar el servidor. */
function writeOptions(dir, patch) {
  const set = kit.plan(OPTIONS, patch) // valida antes de tocar nada
  const file = path.join(dir, SETTINGS)
  const cur = kit.readJson(file)
  const by = new Map(OPTIONS.map((o) => [o.k, o]))
  for (const [k, raw] of set) {
    const o = by.get(k)
    cur[k] = o.t === 'bool' ? raw === 'true' : o.t === 'int' ? Number(raw) : raw
  }
  kit.writeJson(file, cur)
  return true
}

/** Las listas del propio servidor (solo lectura): administradores y vetados. */
function readLists(dir) {
  return {
    admins: kit.readNameList(path.join(dir, 'server-adminlist.json'), { nameRe: NAME }).map((x) => x.name),
    banned: kit.readNameList(path.join(dir, 'server-banlist.json'), { nameRe: NAME }).map((x) => ({ name: x.name, reason: x.reason }))
  }
}

const ACTIONS = new Map([['kick', '/kick'], ['ban', '/ban'], ['pardon', '/unban'], ['op', '/promote'], ['deop', '/demote']])

/** Una acción sobre un jugador → la orden que se escribe en la consola. Lanza si el nombre o la acción no valen. */
function adminCommand(action, name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('Ese nombre de jugador no vale.')
  const c = ACTIONS.get(action) // un Map: una acción como «__proto__» no puede colarse
  if (!c) throw new Error('Esta acción no existe en Factorio.')
  return `${c} ${name}`
}

const ADMIN = Object.freeze({
  nameRe: NAME.source, nameMax: 60, nameHint: 'solo letras, números, «_», «.» y «-»',
  online: Object.freeze([
    Object.freeze({ id: 'kick', label: 'Expulsar', icon: 'door', tone: 'warn', done: '{n} ha sido expulsado.' }),
    Object.freeze({ id: 'op', label: 'Hacer administrador', icon: 'crown', undo: Object.freeze({ id: 'deop', label: 'Quitar administrador', list: 'admins' }) }),
    Object.freeze({ id: 'ban', label: 'Vetar', icon: 'ban', tone: 'danger', twoStep: true, done: '{n} ha sido vetado.' })
  ]),
  lists: Object.freeze([
    Object.freeze({ id: 'admins', label: 'Administradores', add: 'op', remove: 'deop', addLabel: 'Hacer administrador', addDone: '{n} ya es administrador.', placeholder: 'Nombre del nuevo administrador', empty: 'No hay administradores.', emptyIcon: 'crown', tag: 'Administrador' }),
    Object.freeze({ id: 'banned', label: 'Vetados', add: 'ban', remove: 'pardon', addLabel: 'Vetar', addDone: '{n} ha sido vetado.', removeLabel: 'Perdonar', removeIcon: 'restore', placeholder: 'Nombre de a quién vetar', empty: 'Nadie está vetado.', emptyIcon: 'ban' })
  ])
})

const QUICK = Object.freeze([
  { id: 'save', label: 'Guardar el mundo', cmd: '/save', icon: 'save' },
  { id: 'players', label: 'Quién está conectado', cmd: '/players online', icon: 'users' }
])

/** Factorio no puede congelar el guardado: se fuerza un guardado y se copia el último mapa. */
const SNAPSHOT = Object.freeze({ off: null, flush: '/save', on: null, done: /Saving finished/i })

const CAPS = Object.freeze({ maxPlayers: true, relocatable: true, readyByPort: true, quick: QUICK, snapshot: true })

module.exports = { id: 'factorio', before, args, parseLine, OPTIONS, readOptions, writeOptions, readLists, adminCommand, ADMIN, SNAPSHOT, CAPS, NAME, SETTINGS, hasSave }
