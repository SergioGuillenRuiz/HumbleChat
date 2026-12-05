'use strict'
// Minecraft Java como PLANTILLA local (sin Electron y SIN red): Pchat no descarga el servidor ni Java; la persona trae su `server.jar` (el oficial,
// Paper, Fabric…) y aquí solo se hace lo que es propio de Minecraft:
//  · escribir `eula.txt` si la persona aceptó el EULA (y solo entonces),
//  · fijar en `server.properties` lo que Pchat necesita en CADA arranque —escuchar solo en 127.0.0.1 en el puerto elegido, sin consola remota
//    y, si la persona lo pide, cuentas no premium— y conservar todo lo demás tal cual,
//  · entender la consola (cuándo está listo, quién entra y sale, por qué falla) y preguntarle cuánta gente hay («Server List Ping»).
const fs = require('fs')
const net = require('net')
const path = require('path')

const EULA_URL = 'https://aka.ms/MinecraftEULA'

/** `server.properties` con lo que fija Pchat (el resto lo conserva tal cual: la persona puede tocarlo). */
function writeProperties(dir, { port, maxPlayers, motd, offline }) {
  const file = path.join(dir, 'server.properties')
  const keep = new Map()
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^([^#=\s][^=]*)=(.*)$/.exec(line)
      if (m) keep.set(m[1].trim(), m[2])
    }
  } catch {}
  // Lo que Pchat fija SIEMPRE (al arrancar se reescribe): solo escucha en este equipo, en el puerto elegido.
  keep.set('server-ip', '127.0.0.1')
  keep.set('server-port', String(port))
  keep.set('query.port', String(port))
  keep.set('enable-query', 'false')
  keep.set('enable-rcon', 'false') // no se abre ninguna consola remota
  if (typeof offline === 'boolean') keep.set('online-mode', String(!offline)) // «no premium» = sin comprobar las cuentas con Mojang
  if (!keep.has('max-players') || maxPlayers) keep.set('max-players', String(maxPlayers || 10))
  if (motd && !keep.has('motd')) keep.set('motd', String(motd).replace(/[\r\n\\]/g, ' ').slice(0, 60))
  const out = ['# Pchat fija server-ip, server-port, rcon y online-mode en cada arranque; el resto es tuyo.', ...[...keep].map(([k, v]) => `${k}=${v}`)].join('\n') + '\n'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, out)
}

/** ¿La carpeta ya tiene el EULA aceptado (porque la persona lo hizo antes, a mano)? */
function eulaAccepted(dir) {
  try { return /^\s*eula\s*=\s*true\s*$/im.test(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8').slice(0, 4096)) } catch { return false }
}

/** Antes de cada arranque: el EULA (solo si la persona lo aceptó) y la configuración. */
function before(rec, { dir }) {
  if (rec.eula === true) fs.writeFileSync(path.join(dir, 'eula.txt'), '# Aceptado por la persona al crear el servidor en Pchat: ' + EULA_URL + '\neula=true\n')
  else if (!eulaAccepted(dir)) throw new Error('Hay que aceptar el EULA de Minecraft para tener un servidor.')
  writeProperties(dir, { port: rec.port, maxPlayers: rec.maxPlayers, motd: rec.name, offline: typeof rec.offline === 'boolean' ? rec.offline : undefined })
}

/** Una línea de la consola del servidor → qué ha pasado (null si no es nada que interese). */
function parseLine(line) {
  const s = String(line || '')
  if (/\]: Done \([\d.,]+s\)!/.test(s)) return { e: 'ready' }
  if (/\]: Stopping (the )?server/.test(s)) return { e: 'stopping' }
  let m = /\]: ([A-Za-z0-9_]{1,16}) joined the game/.exec(s)
  if (m) return { e: 'join', name: m[1] }
  m = /\]: ([A-Za-z0-9_]{1,16}) left the game/.exec(s)
  if (m) return { e: 'leave', name: m[1] }
  if (/\]: Failed to start the minecraft server|\]: Perhaps a server is already running on that port|FAILED TO BIND TO PORT/.test(s)) return { e: 'failed', why: 'port' }
  if (/You need to agree to the EULA/.test(s)) return { e: 'failed', why: 'eula' }
  m = /(?:class file version|compiled by a more recent version of the Java Runtime).*?(\d{2})\.0/.exec(s)
  if (m) return { e: 'failed', why: 'java', java: Number(m[1]) - 44 }
  if (/UnsupportedClassVersionError/.test(s)) return { e: 'failed', why: 'java' }
  if (/OutOfMemoryError/.test(s)) return { e: 'failed', why: 'memory' }
  return null
}

const varint = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x) } while (n); return Buffer.from(b) }
const pkt = (payload) => Buffer.concat([varint(payload.length), payload])

/** «Server List Ping» de Minecraft contra una dirección local: jugadores conectados, máximo y versión. Devuelve null si no contesta. */
function ping(port, { host = '127.0.0.1', timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    let buf = Buffer.alloc(0)
    let done = false
    const end = (v) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(v) }
    const t = setTimeout(() => end(null), timeoutMs)
    s.on('error', () => end(null))
    s.on('close', () => end(null))
    s.on('connect', () => {
      const hs = Buffer.concat([varint(0), varint(767), varint(Buffer.byteLength(host)), Buffer.from(host), Buffer.from([(port >> 8) & 0xff, port & 0xff]), varint(1)])
      s.write(Buffer.concat([pkt(hs), pkt(varint(0))]))
    })
    s.on('data', (c) => {
      buf = Buffer.concat([buf, c])
      try {
        let o = 0
        const rd = () => { let r = 0; let sh = 0; for (;;) { if (o >= buf.length) throw new Error('corto'); const b = buf[o++]; r |= (b & 0x7f) << sh; if (!(b & 0x80)) return r; sh += 7; if (sh > 35) throw new Error('largo') } }
        const len = rd()
        const start = o
        if (buf.length - start < len) return // aún no está entero
        if (rd() !== 0) return end(null)
        const sl = rd()
        const json = JSON.parse(buf.subarray(o, o + sl).toString('utf8'))
        end({ online: Number(json?.players?.online) || 0, max: Number(json?.players?.max) || 0, version: String(json?.version?.name || '').slice(0, 40) })
      } catch (e) { if (e.message !== 'corto') end(null) }
    })
  })
}


// ───────────── Administración (consola, jugadores, opciones) ─────────────
const PLAYER = /^[A-Za-z0-9_.]{1,20}$/

/** Opciones de `server.properties` que la persona puede cambiar desde Pchat. Pchat fija aparte (en cada arranque) la dirección, el puerto, rcon y las cuentas. */
const OPTIONS = Object.freeze([
  { k: 'gamemode', label: 'Modo de juego', hint: 'El de quien entra por primera vez.', t: 'enum', def: 'survival', values: [['survival', 'Supervivencia'], ['creative', 'Creativo'], ['adventure', 'Aventura'], ['spectator', 'Espectador']] },
  { k: 'difficulty', label: 'Dificultad', t: 'enum', def: 'easy', values: [['peaceful', 'Pacífico'], ['easy', 'Fácil'], ['normal', 'Normal'], ['hard', 'Difícil']] },
  { k: 'pvp', label: 'Combate entre jugadores', t: 'bool', def: true },
  { k: 'hardcore', label: 'Modo extremo', hint: 'Quien muere queda como espectador.', t: 'bool', def: false },
  { k: 'allow-flight', label: 'Permitir volar', hint: 'Evita que echen a quien vuela con mods o con elytras lentas.', t: 'bool', def: false },
  { k: 'allow-nether', label: 'Permitir el Nether', t: 'bool', def: true },
  { k: 'spawn-monsters', label: 'Monstruos', t: 'bool', def: true },
  { k: 'spawn-animals', label: 'Animales', t: 'bool', def: true },
  { k: 'spawn-npcs', label: 'Aldeanos', t: 'bool', def: true },
  { k: 'enable-command-block', label: 'Bloques de comandos', t: 'bool', def: false },
  { k: 'force-gamemode', label: 'Forzar el modo de juego', hint: 'Cada vez que entran, aunque tuvieran otro.', t: 'bool', def: false },
  { k: 'white-list', label: 'Lista blanca', hint: 'Solo entra quien está en la lista.', t: 'bool', def: false },
  { k: 'view-distance', label: 'Distancia de visión', hint: 'En chunks. Menos = va más fluido.', t: 'int', def: 10, min: 3, max: 32 },
  { k: 'simulation-distance', label: 'Distancia de simulación', t: 'int', def: 10, min: 3, max: 32 },
  { k: 'spawn-protection', label: 'Protección del inicio', hint: 'Radio en bloques donde solo los operadores construyen.', t: 'int', def: 16, min: 0, max: 64 },
  { k: 'motd', label: 'Mensaje de la lista de servidores', t: 'text', def: '', max: 60 }
])
const OPTION = new Map(OPTIONS.map((o) => [o.k, o]))

function readProps(dir) {
  const m = new Map()
  try { for (const line of fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').split(/\r?\n/)) { const x = /^([^#=\s][^=]*)=(.*)$/.exec(line); if (x) m.set(x[1].trim(), x[2]) } } catch {}
  return m
}

/** Las opciones con su valor actual (o el de fábrica si el archivo aún no existe). */
function readOptions(dir) {
  const p = readProps(dir)
  return OPTIONS.map((o) => {
    const raw = p.get(o.k)
    let value = o.def
    if (raw !== undefined) {
      if (o.t === 'bool') value = raw.trim() === 'true'
      else if (o.t === 'int') { const n = parseInt(raw, 10); value = Number.isFinite(n) ? Math.max(o.min, Math.min(o.max, n)) : o.def } else if (o.t === 'enum') value = o.values.some(([v]) => v === raw.trim()) ? raw.trim() : o.def
      else value = raw.slice(0, o.max)
    }
    return { k: o.k, label: o.label, hint: o.hint || null, t: o.t, values: o.values || null, min: o.min ?? null, max: o.max ?? null, value }
  })
}

/** Cambia opciones (solo las de la lista, con su tipo y rango) y conserva el resto del archivo tal cual. Se aplican al reiniciar el servidor. */
function writeOptions(dir, patch) {
  if (!patch || typeof patch !== 'object') throw new Error('Datos no válidos.')
  const set = new Map()
  for (const [k, v] of Object.entries(patch)) {
    const o = OPTION.get(k)
    if (!o) throw new Error('Esa opción no se puede cambiar desde aquí.')
    if (o.t === 'bool') { if (typeof v !== 'boolean') throw new Error('Valor no válido.'); set.set(k, String(v)) } else if (o.t === 'int') { if (!Number.isInteger(v) || v < o.min || v > o.max) throw new Error(`«${o.label}» va de ${o.min} a ${o.max}.`); set.set(k, String(v)) } else if (o.t === 'enum') { if (!o.values.some(([x]) => x === v)) throw new Error('Valor no válido.'); set.set(k, v) } else { if (typeof v !== 'string') throw new Error('Valor no válido.'); set.set(k, v.replace(/[\u0000-\u001f\\]/g, ' ').slice(0, o.max)) }
  }
  const file = path.join(dir, 'server.properties')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch {}
  const lines = text ? text.split(/\r?\n/) : []
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const seen = new Set()
  const out = lines.map((line) => {
    const x = /^([^#=\s][^=]*)=(.*)$/.exec(line)
    if (x && set.has(x[1].trim())) { seen.add(x[1].trim()); return `${x[1].trim()}=${set.get(x[1].trim())}` }
    return line
  })
  for (const [k, v] of set) if (!seen.has(k)) out.push(`${k}=${v}`)
  fs.writeFileSync(file, out.join('\n') + '\n')
  return true
}

/** Listas de jugadores que guarda el propio servidor (solo lectura): lista blanca, operadores y expulsados. */
function readLists(dir) {
  const rd = (name, pick) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 2_000_000))
      return (Array.isArray(j) ? j : []).slice(0, 500).map(pick).filter(Boolean)
    } catch { return [] }
  }
  const nm = (x) => (typeof x?.name === 'string' && PLAYER.test(x.name) ? x.name : null)
  return {
    whitelist: rd('whitelist.json', nm),
    ops: rd('ops.json', nm),
    banned: rd('banned-players.json', (x) => (nm(x) ? { name: x.name, reason: typeof x.reason === 'string' ? x.reason.replace(/[\u0000-\u001f]/g, ' ').slice(0, 80) : '' } : null))
  }
}

const ADMIN_ACTIONS = new Map([['kick', 'kick'], ['ban', 'ban'], ['pardon', 'pardon'], ['op', 'op'], ['deop', 'deop'], ['wl-add', 'whitelist add'], ['wl-remove', 'whitelist remove']])

/** Una acción sobre un jugador → la orden que se escribe en la consola. Lanza si el nombre o la acción no valen. */
function adminCommand(action, name) {
  if (typeof name !== 'string' || !PLAYER.test(name)) throw new Error('Ese nombre de jugador no vale.')
  const c = ADMIN_ACTIONS.get(action) // un Map: una acción como «__proto__» no puede colarse
  if (!c) throw new Error('Acción no válida.')
  return `${c} ${name}`
}

/** Atajos de la consola. */
const QUICK = Object.freeze([
  { id: 'save', label: 'Guardar el mundo', cmd: 'save-all', icon: 'save' },
  { id: 'day', label: 'Hacer de día', cmd: 'time set day', icon: 'sun' },
  { id: 'clear', label: 'Despejar el tiempo', cmd: 'weather clear', icon: 'cloud' },
  { id: 'list', label: 'Quién está conectado', cmd: 'list', icon: 'users' }
])

/** Cómo congelar el guardado mientras se hace una copia en caliente. */
const SNAPSHOT = Object.freeze({ off: 'save-off', flush: 'save-all flush', on: 'save-on', done: /Saved the (game|world)|Saved the world/ })

// Lo que la interfaz enseña en «Jugadores»: acciones sobre quien está dentro y las listas del propio servidor. Los `id` de acciones y de listas son los
// que reconoce `adminCommand`/`readLists`; la interfaz no inventa ninguno.
const ADMIN = Object.freeze({
  nameRe: PLAYER.source, nameMax: 20, nameHint: 'solo letras, números, «_» y «.» (hasta 20)',
  online: Object.freeze([
    Object.freeze({ id: 'kick', label: 'Expulsar', icon: 'door', tone: 'warn', done: '{n} ha sido expulsado.' }),
    Object.freeze({ id: 'op', label: 'Hacer operador', icon: 'crown', undo: Object.freeze({ id: 'deop', label: 'Quitar operador', list: 'ops' }) }),
    Object.freeze({ id: 'ban', label: 'Vetar', icon: 'ban', tone: 'danger', twoStep: true, done: '{n} ha sido vetado.' })
  ]),
  lists: Object.freeze([
    Object.freeze({ id: 'whitelist', label: 'Lista blanca', add: 'wl-add', remove: 'wl-remove', addLabel: 'Añadir', addDone: '{n} puede entrar.', placeholder: 'Nombre de quien puede entrar', empty: 'La lista blanca está vacía.', emptyIcon: 'shield', tag: 'En la lista blanca',
      toggle: Object.freeze({ option: 'white-list', label: 'Solo entra quien esté en la lista', on: 'whitelist on', off: 'whitelist off', onMsg: 'Lista blanca activada: solo entran los de la lista.', offMsg: 'Lista blanca desactivada: entra quien tenga la dirección.' }) }),
    Object.freeze({ id: 'ops', label: 'Operadores', add: 'op', remove: 'deop', addLabel: 'Hacer operador', addDone: '{n} ya es operador.', placeholder: 'Nombre del nuevo operador', empty: 'No hay operadores.', emptyIcon: 'crown', tag: 'Operador' }),
    Object.freeze({ id: 'banned', label: 'Vetados', add: 'ban', remove: 'pardon', addLabel: 'Vetar', addDone: '{n} ha sido vetado.', removeLabel: 'Perdonar', removeIcon: 'restore', placeholder: 'Nombre de a quién vetar', empty: 'Nadie está vetado.', emptyIcon: 'ban' })
  ])
})

const CAPS = Object.freeze({ players: true, options: true, count: true, quick: QUICK, snapshot: true, maxPlayers: true, noSlash: true, relocatable: true })

module.exports = { id: 'minecraft', eulaUrl: EULA_URL, before, eulaAccepted, parseLine, ping, writeProperties, OPTIONS, readOptions, writeOptions, readLists, adminCommand, ADMIN, PLAYER, SNAPSHOT, CAPS }
