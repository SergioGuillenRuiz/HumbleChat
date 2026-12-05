'use strict'
// Terraria (el servidor oficial `TerrariaServer` y también tModLoader) como PLANTILLA local, sin Electron y SIN red. Pchat no descarga el
// juego: la persona trae su carpeta. Aquí solo se hace lo propio de Terraria:
//  · fijar en `serverconfig.txt` lo que Pchat necesita en CADA arranque (el puerto, los jugadores y NO abrir puertos en el router) y conservar
//    todo lo demás; si no hay mundo, pedir que se cree uno (si no, el servidor se queda esperando una respuesta que nadie puede darle),
//  · arrancarlo con `-config serverconfig.txt`,
//  · entender su consola (cuándo está listo, quién entra y sale) y traducir las acciones de administración a sus órdenes.
//
// NO PROBADO CON EL SERVIDOR REAL (aquí no hay una copia del juego): los formatos de la consola y del archivo salen de su documentación y de
// registros de servidores reales; las pruebas usan un servidor falso con esos mismos formatos.
const fs = require('fs')
const path = require('path')
const kit = require('./optkit')

const CONFIG = 'serverconfig.txt'
// El nombre de un personaje: 1 a 20 caracteres, sin control y sin empezar por «<» (así una frase de chat con «<Ana> …» no se hace pasar por un nombre).
const NAME = /^[^\s<"\\\u0000-\u001f\u007f][^"\\\u0000-\u001f\u007f]{0,19}$/

/** Una línea de la consola del servidor → qué ha pasado (null si no es nada que interese). */
function parseLine(line) {
  // La consola de Terraria pinta un «:» de aviso al esperar órdenes y, con la salida redirigida, queda pegado delante de la línea siguiente.
  const s = String(line || '').replace(/^(?:\s*:\s*)+/, '').trimEnd()
  if (/^Server started\.?$/.test(s)) return { e: 'ready' }
  let m = /^([^\s<][^\n]{0,19}) has joined\.$/.exec(s)
  if (m) return { e: 'join', name: m[1] }
  m = /^([^\s<][^\n]{0,19}) has left\.$/.exec(s)
  if (m) return { e: 'leave', name: m[1] }
  return null
}

/** Un nombre de mundo que sirve de nombre de archivo en cualquier sistema. */
function worldName(name) {
  const n = String(name || '').replace(/[^\p{L}\p{N} _-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30)
  return n || 'Pchat'
}

/** Antes de cada arranque: puerto, jugadores y sin UPnP; y un mundo que se cree solo si aún no hay ninguno. */
function before(rec, { dir }) {
  const file = path.join(dir, CONFIG)
  const cur = kit.readKv(file)
  const set = new Map()
  set.set('port', String(rec.port))
  set.set('maxplayers', String(Math.max(1, Math.min(255, Math.round(rec.maxPlayers) || 8))))
  set.set('upnp', '0') // Pchat no toca el router: la sala entra por el túnel
  const world = (cur.get('world') || '').trim()
  if (!world && !cur.has('autocreate')) {
    const wn = worldName(rec.name)
    const own = (cur.get('worldpath') || '').trim() // si la persona ya dijo dónde van los mundos, se respeta
    const worlds = own || path.join(dir, 'Worlds')
    fs.mkdirSync(worlds, { recursive: true })
    if (!own) set.set('worldpath', worlds)
    set.set('world', path.join(worlds, wn + '.wld'))
    set.set('worldname', wn)
    set.set('autocreate', '2') // mediano
  } else if (world && !cur.has('autocreate') && !fs.existsSync(world)) {
    // la persona apuntó a un mundo que aún no existe: se crea (sin esto, el servidor preguntaría por consola)
    set.set('autocreate', '2')
    if (!cur.has('worldname')) set.set('worldname', worldName(path.basename(world, path.extname(world))))
  }
  kit.writeKv(file, set, { header: '# Pchat fija port, maxplayers y upnp en cada arranque; el resto es tuyo.' })
}

/** Argumentos que añade Pchat al arrancar (los que escriba la persona van DESPUÉS y mandan). */
function args(rec) {
  const own = Array.isArray(rec.args) ? rec.args : []
  if (own.some((a) => /^-{1,2}config$/i.test(a))) return []
  return ['-config', CONFIG]
}

// ───────────── Administración ─────────────
const OPTIONS = Object.freeze([
  { k: 'password', label: 'Contraseña del servidor', hint: 'Vacía = sin contraseña. Quien entre la tendrá que escribir.', t: 'text', def: '', max: 40 },
  { k: 'motd', label: 'Mensaje de bienvenida', hint: 'Lo ven los jugadores al entrar.', t: 'text', def: '', max: 80 },
  { k: 'difficulty', label: 'Dificultad del mundo', hint: 'Solo se aplica al CREAR un mundo nuevo.', t: 'enum', def: '0', values: [['0', 'Clásico'], ['1', 'Experto'], ['2', 'Maestro'], ['3', 'Viaje']] },
  { k: 'secure', label: 'Protección contra trampas', hint: 'Evita que modifiquen el juego para hacer trampas.', t: 'bool', def: true, yes: '1', no: '0' },
  { k: 'npcstream', label: 'Suavidad de los enemigos', hint: 'Más alto = menos saltos de los enemigos, pero más datos. 0 lo desactiva.', t: 'int', def: 15, min: 0, max: 60 }
])

function readOptions(dir) {
  const kv = kit.readKv(path.join(dir, CONFIG))
  return kit.describe(OPTIONS, (k) => kv.get(k))
}

/** Cambia opciones (solo las de la lista, con su tipo y rango, todo o nada); se aplican al reiniciar el servidor. */
function writeOptions(dir, patch) {
  const set = kit.plan(OPTIONS, patch)
  kit.writeKv(path.join(dir, CONFIG), set, { header: '# Pchat fija port, maxplayers y upnp en cada arranque; el resto es tuyo.' })
  return true
}

const ACTIONS = new Map([['kick', 'kick'], ['ban', 'ban']])

/** Una acción sobre un jugador → la orden que se escribe en la consola. Lanza si el nombre o la acción no valen. */
function adminCommand(action, name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('Ese nombre de jugador no vale.')
  const c = ACTIONS.get(action) // un Map: una acción como «__proto__» no puede colarse
  if (!c) throw new Error('Esta acción no existe en Terraria.')
  return `${c} ${name}`
}

/** Lo que la interfaz enseña en «Jugadores» (Terraria no guarda listas de nombres que se puedan leer aquí: solo quién está y acciones). */
const ADMIN = Object.freeze({
  nameRe: NAME.source, nameMax: 20, nameHint: 'hasta 20 caracteres, sin empezar por «<»',
  online: Object.freeze([
    Object.freeze({ id: 'kick', label: 'Expulsar', icon: 'door', tone: 'warn', done: '{n} ha sido expulsado.' }),
    Object.freeze({ id: 'ban', label: 'Vetar', icon: 'ban', tone: 'danger', twoStep: true, done: '{n} ha sido vetado.' })
  ]),
  lists: Object.freeze([])
})

const QUICK = Object.freeze([
  { id: 'save', label: 'Guardar el mundo', cmd: 'save', icon: 'save' },
  { id: 'dawn', label: 'Amanecer', cmd: 'dawn', icon: 'sun' },
  { id: 'midnight', label: 'Medianoche', cmd: 'midnight', icon: 'clock' },
  { id: 'playing', label: 'Quién está conectado', cmd: 'playing', icon: 'users' }
])

/** Cómo asegurar que el mundo está en disco antes de copiarlo en caliente (Terraria no puede congelar el guardado). */
const SNAPSHOT = Object.freeze({ off: null, flush: 'save', on: null, done: /World saved/i })

const CAPS = Object.freeze({ maxPlayers: true, relocatable: true, readyByPort: true, quick: QUICK, snapshot: true })

module.exports = { id: 'terraria', before, args, parseLine, OPTIONS, readOptions, writeOptions, adminCommand, ADMIN, SNAPSHOT, CAPS, NAME, worldName, CONFIG }
