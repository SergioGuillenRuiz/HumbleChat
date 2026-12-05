'use strict'
// Servidores de juego propios: Pchat enciende, vigila y apaga el servidor de CUALQUIER juego que la persona tenga en una carpeta de su equipo.
// Sin Electron y sin red: lo que necesita de fuera llega por parámetros. Pchat NO descarga nada (ni el servidor, ni Java, ni mods): la persona
// trae sus archivos y aquí solo se orquestan.
//
// Reglas (a propósito):
//  · Lo que se ejecuta sale SIEMPRE del registro (`servers.json`), que solo escribe `create` con lo que eligió la persona en el diálogo del
//    sistema (gamemain.js). Nunca se lanza «lo que diga un mensaje».
//  · Sin shell (salvo los .bat/.cmd de Windows, que no hay otra forma), con argumentos en lista y con la carpeta del servidor como directorio.
//  · «Encendido» = el puerto está abierto (o, en Minecraft, su consola dice «Done»). Se apaga con el comando de su consola si el juego lo
//    tiene (`stop`: guarda el mundo), si no con una señal de terminar, y solo si no hace caso se corta a la fuerza, SIEMPRE con todo el grupo
//    de procesos (un `start.sh` que lanza Java no deja a Java huérfano).
//  · Quitar un servidor NUNCA borra sus archivos: son de la persona.
//  · Este módulo NO comparte nada con la sala: eso lo hace `src/main/gamemain.js` con la confirmación de la persona.
const fs = require('fs')
const os = require('os')
const net = require('net')
const dgram = require('dgram')
const path = require('path')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { spawn: nodeSpawn, execFile } = require('child_process')
const javart = require('./javart')
const plan = require('./gameplan')
const portscan = require('./portscan')
const { GAMES } = require('./gamecatalog')
const sched = require('./gamesched')
const { cleanVer, NO_VER } = require('./hostlease')
const worldsync = require('./worldsync')

const LIMITS = Object.freeze({ MAX_SERVERS: 5, MAX_RUNNING: 2, START_MS: 5 * 60_000, STOP_MS: 25_000, KILL_MS: 6_000, POLL_MS: 5_000, LOG_LINES: 300, LINE_MAX: 300, POLICY_MS: 10_000, MIN_MS: 60_000, RESTART_MS: 5_000, RESTART_MAX: 3 })
const NAME_MAX = 40
const NO_JAVA = 'Este servidor es un .jar y hace falta Java, que no encuentro en este equipo. Instálalo (por ejemplo OpenJDK 21 o más nuevo, con tu gestor de programas o desde adoptium.net) y pulsa «Reintentar».'

/** Los límites de las pruebas solo pueden ACORTAR plazos y topes. */
function tighten(base, over) {
  const out = { ...base }
  if (over && typeof over === 'object') for (const k of Object.keys(base)) if (Number.isFinite(over[k]) && over[k] > 0 && over[k] <= base[k]) out[k] = over[k]
  return Object.freeze(out)
}

const clampInt = (v, lo, hi, dflt) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : dflt)
const cleanName = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX)
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
/** Políticas de un servidor (todas apagadas por defecto: nada se hace solo sin que la persona lo pida). */
const POLICY_DEFAULT = Object.freeze({ autoStopMin: 0, autoRestart: false, backupEveryH: 0, backupKeep: 5, backupOnStop: false, schedule: sched.DEFAULT })
function cleanPolicy(p, base = POLICY_DEFAULT) {
  const o = { ...POLICY_DEFAULT, ...base, schedule: sched.cleanSchedule(base?.schedule) }
  if (p && typeof p === 'object') {
    if ('schedule' in p) o.schedule = sched.cleanSchedule(p.schedule, o.schedule) // encendido programado (días, hora local y duración)
    if ('autoStopMin' in p) o.autoStopMin = clampInt(p.autoStopMin, 0, 720, o.autoStopMin) // minutos sin nadie antes de apagar (0 = nunca)
    if ('backupEveryH' in p) o.backupEveryH = clampInt(p.backupEveryH, 0, 168, o.backupEveryH) // horas entre copias automáticas (0 = no)
    if ('backupKeep' in p) o.backupKeep = clampInt(p.backupKeep, 1, 30, o.backupKeep)
    for (const k of ['autoRestart', 'backupOnStop']) if (typeof p[k] === 'boolean') o[k] = p[k]
  }
  return o
}
const HEX64 = /^[0-9a-f]{64}$/
/** Quién puede entrar de la sala: `all` = todos los miembros; `list` = solo los elegidos (el resto no ve ni la oferta). */
function cleanAccess(a, base = { mode: 'all', allow: [] }) {
  const o = { mode: base.mode === 'list' ? 'list' : 'all', allow: [...(base.allow || [])] }
  if (a && typeof a === 'object') {
    if (a.mode === 'all' || a.mode === 'list') o.mode = a.mode
    if (Array.isArray(a.allow)) o.allow = [...new Set(a.allow.filter((x) => typeof x === 'string' && HEX64.test(x)))].slice(0, 32)
  }
  return o
}
const catalog = (id) => (typeof id === 'string' ? GAMES.find((g) => g.id === id) || null : null)
const cleanProtos = (p, dflt) => { const a = (Array.isArray(p) ? p : []).filter((x) => x === 'tcp' || x === 'udp'); return a.length ? [...new Set(a)] : dflt }

/** Memoria por defecto para el juego: un cuarto de la del equipo, entre 1 y 4 GB, en pasos de 512 MB. */
function defaultRamMb(totalBytes = os.totalmem()) {
  return Math.min(4096, Math.max(1024, Math.floor((totalBytes / 1048576) * 0.25 / 512) * 512))
}

/** ¿Se puede escuchar en este puerto en este equipo? (TCP y/o UDP según lo que use el juego) */
const portFree = (port, protos = ['tcp']) => new Promise((resolve) => {
  const tcp = () => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => s.close(() => r(true))) })
  const udp = () => new Promise((r) => { const s = dgram.createSocket('udp4'); s.once('error', () => { try { s.close() } catch {} r(false) }); s.bind(port, '127.0.0.1', () => s.close(() => r(true))) })
  ;(async () => {
    if (protos.includes('tcp') && !(await tcp())) return resolve(false)
    if (protos.includes('udp') && !(await udp())) return resolve(false)
    resolve(true)
  })()
})

/** ¿Hay algo escuchando YA en este puerto de este equipo? TCP: se prueba a conectar; solo-UDP: se mira la lista del sistema. */
async function probePort(port, protos, { listening = portscan.listening } = {}) {
  if (protos.includes('tcp')) {
    return new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port })
      const end = (v) => { clearTimeout(t); s.destroy(); resolve(v) }
      const t = setTimeout(() => end(false), 700)
      s.once('connect', () => end(true))
      s.once('error', () => end(false))
    })
  }
  try {
    const r = await listening()
    return (Array.isArray(r) ? r : r?.list || []).some((l) => l.port === port && l.proto === 'udp' && (l.scope === 'any' || l.scope === 'loopback'))
  } catch { return false }
}

/**
 * El alojamiento rotativo de un servidor (hostrot.js), tal como se guarda: `sid` (32 hex) identifica el servidor rotativo en la sala; `origin`
 * = lo creó esta persona; `willing` = acepta que se le encienda cuando le toque; `ver`/`gen`/`applying` los lleva la propia rotación.
 * Solo lo escribe el proceso principal (gamemain.js, tras la confirmación de la persona): ningún IPC lo recibe tal cual.
 */
function cleanRot(r) {
  if (!r || typeof r !== 'object' || typeof r.sid !== 'string' || !/^[0-9a-f]{32}$/.test(r.sid)) return null
  return { sid: r.sid, on: r.on === true, origin: r.origin === true, willing: r.willing !== false, ver: cleanVer(r.ver) || NO_VER, gen: clampInt(r.gen, 0, 1e9, 0), applying: r.applying === true }
}

class GameHost extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir carpeta de datos (solo guarda `servers.json`)
   * @param {Record<string, any>} [o.hooks] lo propio de un juego por id (`before`, `parseLine`, `ping`, `launch`): hoy, Minecraft
   * @param {(m:string)=>void} [o.log]
   * @param {object} [o.env]
   * @param {object} [o.limits] solo pruebas: acorta plazos
   * @param {Function} [o.findJava]
   * @param {string[]} [o.javaDirs] carpetas extra donde buscar Java (la del que instala Pchat)
   * @param {Function} [o.spawn]
   */
  constructor(o) {
    super()
    this.dir = o.dir
    this.hooks = o.hooks || {}
    this.log = o.log || (() => {})
    this.env = o.env || process.env
    this.limits = tighten(LIMITS, o.limits)
    this.javaDirs = Array.isArray(o.javaDirs) ? o.javaDirs : []
    this._findJava = o.findJava || ((min) => javart.findJava(min, { env: this.env, extraDirs: this.javaDirs }))
    this._spawn = o.spawn || nodeSpawn
    this._listening = o.listening || portscan.listening
    this.clock = typeof o.clock === 'function' ? o.clock : Date.now // solo lo usa el encendido programado (las pruebas lo mueven)
    this.recs = new Map()
    this.rts = new Map()
    this._pingBusy = new Set()
    this._closing = false
    this._load()
    this._pt = setInterval(() => { try { this._policyTick() } catch (e) { this.log('servidores: políticas: ' + e.message) } }, this.limits.POLICY_MS)
    this._pt.unref?.()
  }

  // ───────────── Registro en disco ─────────────
  get _file() { return path.join(this.dir, 'servers.json') }

  _load() {
    let data = null
    try { data = JSON.parse(fs.readFileSync(this._file, 'utf8')) } catch {}
    if (data?.v !== 2) return // el formato anterior (que descargaba servidores) no llegó a publicarse
    for (const r of Array.isArray(data?.servers) ? data.servers : []) {
      try {
        if (typeof r?.id !== 'string' || !/^[0-9a-f]{12}$/.test(r.id) || this.recs.has(r.id)) continue
        if (typeof r.dir !== 'string' || !path.isAbsolute(r.dir) || typeof r.file !== 'string' || !path.isAbsolute(r.file) || !plan.KINDS.includes(r.kind)) continue
        const g = catalog(r.game)
        const rec = {
          id: r.id, name: cleanName(r.name) || g?.name || 'Servidor', game: g ? g.id : null, dir: r.dir, file: r.file, kind: r.kind,
          args: (Array.isArray(r.args) ? r.args : []).slice(0, 40).map((a) => String(a).slice(0, 200)),
          port: clampInt(r.port, 1024, 65535, g?.port || 25565), protos: cleanProtos(r.protos, g?.protos || ['tcp']),
          ramMb: clampInt(r.ramMb, 512, 65536, defaultRamMb()), maxPlayers: clampInt(r.maxPlayers, 1, 100, 10),
          eula: r.eula === true, offline: typeof r.offline === 'boolean' ? r.offline : undefined,
          room: typeof r.room === 'string' ? r.room.slice(0, 80) : null, open: r.open === true, consented: r.consented === true, createdAt: Number(r.createdAt) || Date.now(),
          policy: cleanPolicy(r.policy), access: cleanAccess(r.access),
          schedLast: typeof r.schedLast === 'string' && /^\d{4}-\d\d-\d\d@\d{1,4}$/.test(r.schedLast) ? r.schedLast : '',
          rot: cleanRot(r.rot)
        }
        this.recs.set(rec.id, rec)
        this.rts.set(rec.id, this._newRt('stopped'))
      } catch {}
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const tmp = this._file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ v: 2, servers: [...this.recs.values()] }, null, 1))
      fs.renameSync(tmp, this._file)
    } catch (e) { this.log('servidores: no se pudo guardar el registro: ' + e.message) }
  }

  _newRt(status) {
    return { status, error: null, note: null, players: new Set(), online: 0, max: 0, logs: [], logBase: 0, run: 0, waiters: [], pingAt: 0, emptySince: 0, everReady: false, restarts: [], child: null, exited: null, stopping: false, failWhy: null, needJava: null, startedAt: 0, timers: [], task: null }
  }

  _changed(id) { this.emit('change', id) }

  // ───────────── Lo que se enseña ─────────────
  view(id) {
    const rec = this.recs.get(id)
    const rt = this.rts.get(id)
    if (!rec || !rt) return null
    const g = catalog(rec.game)
    const hook = rec.game ? this.hooks[rec.game] : null
    return {
      id, kind: rec.kind, game: rec.game, gameName: g?.name || 'Servidor propio', name: rec.name, dir: rec.dir, file: path.relative(rec.dir, rec.file) || path.basename(rec.file),
      args: rec.args, port: rec.port, protos: rec.protos, ramMb: rec.ramMb, maxPlayers: rec.maxPlayers, offline: rec.offline ?? null, open: rec.open, consented: rec.consented, room: rec.room, createdAt: rec.createdAt,
      status: rt.status, error: rt.error, note: rt.note, players: [...rt.players], online: rt.online, max: rt.max || (rec.game === 'minecraft' || hook?.CAPS?.maxPlayers ? rec.maxPlayers : 0), startedAt: rt.startedAt || null,
      rot: rec.rot ? { sid: rec.rot.sid, on: rec.rot.on, origin: rec.rot.origin, willing: rec.rot.willing } : null,
      tip: g?.tip || null, policy: { ...rec.policy, schedule: { ...rec.policy.schedule } }, nextStart: sched.nextStart(rec.policy.schedule, new Date(this.clock())), access: { mode: rec.access.mode, allow: [...rec.access.allow] },
      caps: this._caps(rec), run: rt.run
    }
  }

  /** Lo que se puede hacer con este juego (la interfaz solo enseña las pestañas y botones que valen). */
  _caps(rec) {
    const hook = rec.game ? this.hooks[rec.game] : null
    return {
      rot: worldsync.supported(rec.game), // se puede repartir el mundo entre miembros (alojamiento rotativo)
      players: !!(hook?.readLists || hook?.ADMIN), options: !!hook?.readOptions, count: !!hook?.ping, hot: !!hook?.SNAPSHOT, maxPlayers: !!hook?.CAPS?.maxPlayers,
      admin: hook?.ADMIN || null, // qué acciones y listas enseña «Jugadores» (la plantilla del juego lo describe; la interfaz no inventa nada)
      quick: hook?.CAPS?.quick ? hook.CAPS.quick.map((q) => ({ id: q.id, label: q.label, cmd: q.cmd, icon: q.icon })) : []
    }
  }

  list() { return [...this.recs.keys()].map((id) => this.view(id)) }
  games() { return GAMES.map((g) => ({ id: g.id, name: g.name, port: g.port, protos: g.protos, tip: g.tip || null, eulaUrl: this.hooks[g.id]?.eulaUrl || null, template: !!this.hooks[g.id], maxPlayers: !!this.hooks[g.id]?.CAPS?.maxPlayers })) }
  get(id) { return this.recs.get(id) || null }
  /** Puertos de los servidores de Pchat que no están apagados (para no «descubrirlos» como si fueran de otro programa). */
  managedPorts() { const out = new Set(); for (const [id, rec] of this.recs) if (['starting', 'running', 'stopping'].includes(this.rts.get(id)?.status)) out.add(rec.port); return out }

  logs(id) { return this.rts.get(id)?.logs.slice() || [] }

  /** La consola desde una posición: `{run, next, lines:[{n, l}], reset}`. Si la tanda (`run`) cambió —se volvió a encender— se manda todo desde el principio. */
  logsSince(id, since = 0, run = null) {
    const rt = this.rts.get(id)
    if (!rt) return { run: 0, next: 0, lines: [], reset: true }
    const reset = run !== rt.run
    const from = reset ? 0 : Math.max(0, Number(since) || 0)
    const lines = []
    rt.logs.forEach((l, i) => { const n = rt.logBase + i + 1; if (n > from) lines.push({ n, l }) })
    return { run: rt.run, next: rt.logBase + rt.logs.length, lines, reset }
  }

  /** Espera a que la consola diga algo (hasta `ms`): sirve para saber que el juego ya guardó antes de copiar. */
  waitLog(id, re, ms = 8000) {
    const rt = this.rts.get(id)
    if (!rt) return Promise.resolve(false)
    return new Promise((resolve) => {
      const w = { re, resolve: (v) => { clearTimeout(w.t); rt.waiters = rt.waiters.filter((x) => x !== w); resolve(v) } }
      w.t = setTimeout(() => w.resolve(false), ms)
      rt.waiters.push(w)
    })
  }

  /** Escribe una orden en la consola del servidor encendido. La orden sale de la persona (interfaz): se limita a texto de una línea. */
  command(id, text) {
    const rt = this.rts.get(id); const rec = this.recs.get(id)
    if (!rt || !rec) throw new Error('Ese servidor ya no existe.')
    if (rt.status !== 'running' && rt.status !== 'starting') throw new Error('El servidor está apagado: enciéndelo para escribirle.')
    let t = String(text ?? '').trim()
    if (rec.game === 'minecraft' || (rec.game && this.hooks[rec.game]?.CAPS?.noSlash)) t = t.replace(/^\/+/, '') // en la consola de Minecraft las órdenes no llevan barra
    if (!t) throw new Error('Escribe una orden.')
    if (t.length > 256 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(t)) throw new Error('Esa orden no vale: una sola línea y como mucho 256 caracteres.')
    const stdin = rt.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) throw new Error('El servidor no está escuchando órdenes ahora mismo.')
    stdin.write(t + '\n')
    this._push(id, rt, '› ' + t)
    return true
  }

  /** Datos de jugadores (solo juegos que lo saben): quién está, y las listas del propio servidor. */
  playersInfo(id) {
    const rec = this.recs.get(id); const rt = this.rts.get(id)
    const hook = rec?.game ? this.hooks[rec.game] : null
    if (!rec || !(hook?.readLists || hook?.ADMIN)) return null
    return { online: [...rt.players], ...(hook.readLists ? hook.readLists(rec.dir) : {}), live: rt.status === 'running' }
  }

  /** Una acción sobre un jugador (expulsar, vetar, operador, lista blanca): se traduce a la orden del juego y se escribe en su consola. */
  playerAction(id, action, name) {
    const rec = this.recs.get(id)
    const hook = rec?.game ? this.hooks[rec.game] : null
    if (!rec || !hook?.adminCommand) throw new Error('Este juego no se puede administrar desde aquí.')
    return this.command(id, hook.adminCommand(action, name))
  }

  options(id) {
    const rec = this.recs.get(id)
    const hook = rec?.game ? this.hooks[rec.game] : null
    return hook?.readOptions ? hook.readOptions(rec.dir) : null
  }

  setOptions(id, patch) {
    const rec = this.recs.get(id)
    const hook = rec?.game ? this.hooks[rec.game] : null
    if (!hook?.writeOptions) throw new Error('Este juego no tiene opciones aquí.')
    hook.writeOptions(rec.dir, patch)
    this._changed(id)
    return hook.readOptions(rec.dir)
  }

  /** Ajustes de la persona sobre el servidor que se pueden cambiar sin tocar lo que se ejecuta: nombre, jugadores máximos y memoria (al reiniciar). */
  edit(id, patch) {
    const rec = this.recs.get(id)
    if (!rec || !patch || typeof patch !== 'object') throw new Error('Ese servidor ya no existe.')
    if ('name' in patch) { const n = cleanName(patch.name); if (!n) throw new Error('Ponle un nombre al servidor.'); rec.name = n }
    if ('maxPlayers' in patch) rec.maxPlayers = clampInt(patch.maxPlayers, 1, 100, rec.maxPlayers)
    if ('ramMb' in patch) rec.ramMb = clampInt(patch.ramMb, 512, 65536, rec.ramMb)
    this._save(); this._changed(id)
    return this.view(id)
  }

  setPolicy(id, patch) {
    const rec = this.recs.get(id)
    if (!rec) throw new Error('Ese servidor ya no existe.')
    rec.policy = cleanPolicy(patch, rec.policy)
    if (patch && typeof patch === 'object' && 'schedule' in patch) {
      const d = sched.startDue(rec.policy.schedule, new Date(this.clock()), '')
      if (d.key) rec.schedLast = d.key // estás dentro de la ventana de esa hora: ya cuenta como atendida
    }
    this._save(); this._changed(id)
    return this.view(id)
  }

  setAccess(id, patch) {
    const rec = this.recs.get(id)
    if (!rec) throw new Error('Ese servidor ya no existe.')
    rec.access = cleanAccess(patch, rec.access)
    this._save(); this.emit('access', id); this._changed(id)
    return this.view(id)
  }

  /**
   * Alojamiento rotativo: SOLO lo llama el proceso principal (gamemain.js) después de la confirmación de la persona; nunca un IPC con datos de
   * la interfaz. `null` lo quita (el servidor sigue siendo suyo, con el mundo que tenga). Sin `sid` en el parche se conserva el que hubiera.
   */
  setRot(id, patch) {
    const rec = this.recs.get(id)
    if (!rec) throw new Error('Ese servidor ya no existe.')
    if (patch === null) rec.rot = null
    else rec.rot = cleanRot({ ...(rec.rot || {}), ...patch })
    this._save(); this._changed(id)
    return this.view(id)
  }

  /** Cambia solo lo que se permite cambiar desde fuera. */
  mark(id, patch) {
    const rec = this.recs.get(id)
    if (!rec || !patch || typeof patch !== 'object') return false
    for (const k of ['open', 'consented']) if (typeof patch[k] === 'boolean') rec[k] = patch[k]
    if ('room' in patch && (patch.room === null || typeof patch.room === 'string')) rec.room = patch.room && patch.room.slice(0, 80)
    this._save()
    this._changed(id)
    return true
  }

  // ───────────── Crear, encender, apagar ─────────────
  /**
   * Da de alta un servidor (y lo enciende, salvo `start:false`). Devuelve enseguida: el avance llega por `change`.
   * `dir` y `file` tienen que venir de lo que eligió la persona (gamemain.js); aquí solo se comprueba que existen y que son lo que dicen ser.
   * @param {{name:string, dir:string, file:string, kind:'jar'|'script'|'exe', game?:string|null, port?:number, protos?:string[], args?:string|string[], ramMb?:number, maxPlayers?:number, eula?:boolean, offline?:boolean, room?:string|null, open?:boolean, start?:boolean}} o
   */
  async create(o = {}) {
    if (this.recs.size >= this.limits.MAX_SERVERS) throw new Error(`Ya tienes ${this.recs.size} servidores: quita alguno antes de añadir otro.`)
    const name = cleanName(o.name)
    if (!name) throw new Error('Ponle un nombre al servidor.')
    const dir = path.resolve(String(o.dir || ''))
    const file = path.resolve(String(o.file || ''))
    try { if (!fs.statSync(dir).isDirectory()) throw new Error('x') } catch { throw new Error('La carpeta del servidor ya no está.') }
    try { if (!fs.statSync(file).isFile()) throw new Error('x') } catch { throw new Error('No encuentro el archivo con el que se arranca el servidor.') }
    if (!plan.KINDS.includes(o.kind)) throw new Error('Ese tipo de archivo no sirve para arrancar un servidor.')
    const g = o.game == null || o.game === '' ? null : catalog(o.game)
    if (o.game && !g) throw new Error('Ese juego no está en la lista.')
    const port = Number.isInteger(o.port) ? o.port : g?.port
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Dime el puerto que usa el servidor (un número entre 1024 y 65535).')
    const clash = [...this.recs.values()].find((r) => r.port === port && r.protos.some((p) => (o.protos || g?.protos || ['tcp']).includes(p)))
    if (clash) throw new Error(`Tu servidor «${clash.name}» ya usa el puerto ${port}.`)
    const hook = g && this.hooks[g.id]
    const eula = o.eula === true || (hook?.eulaAccepted?.(dir) ?? false)
    if (g?.id === 'minecraft' && !eula) throw new Error('Para tener un servidor de Minecraft hay que aceptar sus condiciones de uso (EULA).')
    const args = Array.isArray(o.args) ? o.args.map((a) => String(a).slice(0, 200)).slice(0, 40) : plan.splitArgs(o.args)
    const id = crypto.randomBytes(6).toString('hex')
    const rec = {
      id, name, game: g ? g.id : null, dir, file, kind: o.kind, args, port, protos: cleanProtos(o.protos, g?.protos || ['tcp']),
      ramMb: clampInt(o.ramMb, 512, 65536, defaultRamMb()), maxPlayers: clampInt(o.maxPlayers, 1, 100, 10), eula, offline: typeof o.offline === 'boolean' ? o.offline : undefined,
      room: typeof o.room === 'string' ? o.room.slice(0, 80) : null, open: o.open === true, consented: false, createdAt: Date.now(),
      policy: cleanPolicy(o.policy), access: cleanAccess(o.access)
    }
    this.recs.set(id, rec)
    this.rts.set(id, this._newRt('stopped'))
    this._save()
    this._changed(id)
    if (o.start !== false) await this.start(id)
    return this.view(id)
  }

  /** Encender. Devuelve enseguida (estado `starting`); si algo falla, queda en `error` con el motivo. */
  async start(id, { keepSched = false } = {}) {
    const rt = this.rts.get(id)
    if (!rt) throw new Error('Ese servidor ya no existe.')
    if (rt.status === 'running' || rt.status === 'starting') return this.view(id)
    if (rt.status === 'stopping') throw new Error('Se está apagando: espera un momento.')
    const running = [...this.rts.values()].filter((r) => r.status === 'running' || r.status === 'starting').length
    if (running >= this.limits.MAX_RUNNING) throw new Error(`Ya tienes ${running} servidores encendidos: apaga uno antes.`)
    rt.status = 'starting'; rt.error = null; rt.note = null; rt.failWhy = null; rt.needJava = null; rt.stopping = false
    if (!keepSched) rt.schedStopAt = 0 // encenderlo a mano cancela la hora de apagar de la programación: lo encendió la persona (la programación la pone después, si es suya)
    rt.players = new Set(); rt.online = 0; rt.max = 0; rt.logs = []; rt.logBase = 0; rt.run++; rt.everReady = false; rt.emptySince = 0; rt.pingAt = 0; rt.startedAt = Date.now()
    this._changed(id)
    rt.task = this._launch(id).catch((e) => {
      this.log(`servidor ${id}: ${e.message}`)
      rt.status = 'error'; rt.error = String(e.message || e).slice(0, 300)
      this._changed(id)
    }).finally(() => { rt.task = null })
    return this.view(id)
  }

  async _launch(id) {
    const rec = this.recs.get(id); const rt = this.rts.get(id)
    const hook = rec.game ? this.hooks[rec.game] : null
    try { if (!fs.statSync(rec.dir).isDirectory()) throw new Error('x') } catch { throw new Error('La carpeta del servidor ya no está. Quita este servidor y añádelo de nuevo.') }
    if (!fs.existsSync(rec.file)) throw new Error('Ya no encuentro el archivo con el que se arranca el servidor.')
    if (!(await portFree(rec.port, rec.protos))) {
      if (hook && (rec.game === 'minecraft' || hook.CAPS?.relocatable)) { // Minecraft, Terraria…: Pchat escribe el puerto en su configuración, así que puede elegir otro
        const old = rec.port
        let p = rec.port + 1
        while (p <= 65535 && (this._portTaken(p, rec) || !(await portFree(p, rec.protos)))) p++
        if (p > 65535) throw new Error('No he encontrado un puerto libre para el servidor.')
        rec.port = p; rt.note = `El puerto ${old} estaba ocupado: ahora usa el ${p}.`
        this._save()
      } else throw new Error(`El puerto ${rec.port} ya lo usa otro programa. ¿Tienes ya este servidor encendido por tu cuenta? Si es así, compártelo desde «Jugar juntos» sin montarlo aquí.`)
    }
    await hook?.before?.(rec, { dir: rec.dir })
    let java = null
    if (rec.kind === 'jar' && !hook?.launch) {
      java = await this._findJava(8)
      if (!java) throw new Error(NO_JAVA)
      rt.javaMajor = java.major
    }
    if (rt.status !== 'starting') return // lo apagaron mientras se preparaba
    // Los argumentos de la plantilla (p. ej. `-config serverconfig.txt`) van ANTES de los que escribió la persona, que son los que mandan.
    const own = hook?.args?.(rec, { dir: rec.dir }) || []
    const l = hook?.launch?.(rec, { dir: rec.dir, java: java?.file }) || plan.buildLaunch(own.length ? { ...rec, args: [...own, ...rec.args] } : rec, { java: java?.file, env: this.env })
    const child = this._spawn(l.cmd, l.args, { cwd: l.cwd, env: { ...this.env, ...(l.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', ...(l.verbatim ? { windowsVerbatimArguments: true } : {}) })
    rt.child = child
    rt.exited = new Promise((resolve) => {
      let done = false
      const fin = (code, sig, err) => {
        if (done) return
        done = true
        for (const t of rt.timers) clearTimeout(t)
        rt.timers = []
        rt.child = null
        const wasRunning = rt.status === 'running' || rt.status === 'starting' || rt.status === 'stopping'
        if (rt.status === 'gone') { /* quitado: no se toca */ } else if (err) { rt.status = 'error'; rt.error = 'No se pudo arrancar el servidor: ' + (err.code === 'ENOENT' ? 'no encuentro el programa.' : err.code === 'EACCES' ? 'el archivo no tiene permiso para ejecutarse.' : err.message) } else if (rt.stopping || code === 0) { rt.status = 'stopped'; rt.error = null } else {
          rt.status = 'error'
          rt.error = {
            port: `El puerto ${rec.port} está ocupado por otro programa.`, eula: 'Falta aceptar el EULA.', memory: 'Se quedó sin memoria: dale más en «Avanzado».',
            java: rt.needJava ? `Este servidor necesita Java ${rt.needJava} o más nuevo` + (rt.javaMajor ? ` y el tuyo es el ${rt.javaMajor}` : '') + '. Instala uno más nuevo.' : 'Este Java es demasiado viejo para este servidor. Instala uno más nuevo.',
            timeout: `Sigue encendido pero no ha abierto el puerto ${rec.port} a tiempo. ¿Es ese el puerto que usa el juego? Míralo en «Avanzado».`
          }[rt.failWhy] || `El servidor se cerró solo (código ${code ?? sig}). Mira el registro.`
        }
        rt.online = 0; rt.players = new Set()
        for (const w of [...rt.waiters]) w.resolve(false)
        this.log(`servidor ${id}: terminó (${err ? err.message : code ?? sig})`)
        if (wasRunning) this.emit('down', id)
        this._changed(id)
        resolve()
        if (rt.status === 'error' && !err && rt.everReady) this._maybeRestart(id)
      }
      child.once('error', (e) => fin(null, null, e))
      child.once('exit', (code, sig) => fin(code, sig, null))
    })
    this._pipeLines(id, child.stdout)
    this._pipeLines(id, child.stderr)
    child.stdin?.on?.('error', () => {})
    rt.timers.push(setTimeout(() => {
      if (rt.status === 'starting') { rt.failWhy = 'timeout'; this._signal(id, 'SIGTERM'); rt.timers.push(setTimeout(() => this._signal(id, 'SIGKILL'), this.limits.KILL_MS)) }
    }, this.limits.START_MS))
    this._watchReady(id, hook)
    this._pollLoop(id, hook)
    this._changed(id)
  }

  _portTaken(p, except) { for (const r of this.recs.values()) if (r !== except && r.port === p) return true; return false }

  _pipeLines(id, stream) {
    if (!stream) return
    const rt = this.rts.get(id)
    let buf = ''
    stream.setEncoding?.('utf8')
    stream.on('data', (chunk) => {
      buf += chunk
      if (buf.length > 64 * 1024) buf = buf.slice(-4096) // una línea eterna no come memoria
      let i
      while ((i = buf.search(/\r?\n/)) >= 0) {
        const line = stripAnsi(buf.slice(0, i)).slice(0, this.limits.LINE_MAX)
        buf = buf.slice(buf.indexOf('\n', i) + 1)
        if (line.trim()) this._onLine(id, rt, line)
      }
    })
  }

  _push(id, rt, line) {
    rt.logs.push(line)
    if (rt.logs.length > this.limits.LOG_LINES) { const n = rt.logs.length - this.limits.LOG_LINES; rt.logs.splice(0, n); rt.logBase += n }
    this.emit('log', id)
  }

  _onLine(id, rt, line) {
    this._push(id, rt, line)
    for (const w of [...rt.waiters]) if (w.re.test(line)) w.resolve(true)
    const rec = this.recs.get(id)
    const ev = (rec?.game ? this.hooks[rec.game] : null)?.parseLine?.(line)
    if (!ev) return
    if (ev.e === 'ready') this._ready(id)
    else if (ev.e === 'join') { if (rt.players.size < 1000) rt.players.add(String(ev.name).slice(0, 60)); rt.online = Math.max(rt.online, rt.players.size); this._changed(id) }
    else if (ev.e === 'leave') { rt.players.delete(ev.name); rt.online = rt.players.size; this._changed(id) }
    else if (ev.e === 'failed') { rt.failWhy = ev.why; if (ev.java) rt.needJava = ev.java }
  }

  _ready(id) {
    const rt = this.rts.get(id)
    if (rt?.status !== 'starting') return
    rt.status = 'running'; rt.everReady = true; rt.emptySince = Date.now(); this.emit('ready', id); this._changed(id)
  }

  /** Política «reiniciar si se cae»: solo si ya había llegado a estar encendido, con un tope (3 en 10 minutos) para no entrar en un bucle. */
  _maybeRestart(id) {
    const rec = this.recs.get(id); const rt = this.rts.get(id)
    if (!rec?.policy.autoRestart || rec.rot?.on || !rt || this._closing || rt.status !== 'error') return // en un servidor rotativo, tras una caída decide el turno
    const now = Date.now()
    rt.restarts = rt.restarts.filter((t) => now - t < 10 * 60_000)
    if (rt.restarts.length >= this.limits.RESTART_MAX) { rt.error = (rt.error || 'El servidor se cerró solo.') + ' No lo he vuelto a encender: se ha caído demasiadas veces seguidas.'; this._changed(id); return }
    rt.restarts.push(now)
    this.emit('restarting', id)
    const t = setTimeout(() => {
      const cur = this.rts.get(id)
      if (!this._closing && cur?.status === 'error' && this.recs.get(id)?.policy.autoRestart) this.start(id, { keepSched: true }).then(() => { const r = this.rts.get(id); if (r) { r.note = 'Se cayó y Pchat lo ha vuelto a encender.'; this._changed(id) } }).catch(() => {})
    }, this.limits.RESTART_MS)
    t.unref?.()
  }

  /** Encendido programado: enciende a la hora (una vez por día y hora) y apaga lo que encendió ella cuando acaba su duración. */
  _scheduleTick() {
    const nowMs = this.clock()
    for (const [id, rec] of this.recs) {
      const rt = this.rts.get(id)
      if (!rt) continue
      if (rec.rot?.on) { rt.schedStopAt = 0; continue } // en un servidor rotativo lo enciende y lo apaga el turno, no una hora
      const hook = rec.game ? this.hooks[rec.game] : null
      if (rt.status === 'stopped' || rt.status === 'error') rt.schedStopAt = 0 // si lo apagó la persona (o se cayó), ya no hay nada que apagar
      if (rt.schedStopAt && !rt.stopping && (rt.status === 'running' || rt.status === 'starting')
        && sched.stopDue({ stopAt: rt.schedStopAt, now: nowMs, online: Math.max(rt.online, rt.players.size), known: !!hook?.ping || !!hook?.parseLine })) {
        rt.schedStopAt = 0
        this.emit('schedstop', id)
        this.stop(id).catch(() => {})
        continue
      }
      const s = rec.policy.schedule
      const d = sched.startDue(s, new Date(nowMs), rec.schedLast || '')
      if (!d.due || this._closing) continue
      rec.schedLast = d.key; this._save() // se atiende UNA vez: apagarlo a mano dentro de la ventana no lo vuelve a encender
      if (rt.status !== 'stopped' && rt.status !== 'error') continue // ya está encendido (o apagándose): no se toca
      this.emit('schedstart', id)
      this.start(id).then(() => {
        const cur = this.rts.get(id)
        if (!cur) return
        cur.schedStopAt = s.forMin > 0 ? d.startMs + s.forMin * 60_000 : 0
        cur.note = 'Encendido por la programación.'; this._changed(id)
      }).catch((e) => { const cur = this.rts.get(id); if (cur) { cur.note = 'La programación no pudo encenderlo: ' + String(e?.message || e).slice(0, 160); this._changed(id) } this.log('servidores: encendido programado de «' + rec.name + '»: ' + e?.message) })
    }
  }

  /** Política «apagar si no hay nadie»: solo con juegos que saben cuánta gente hay y con datos recientes (sin datos fiables no se apaga a nadie). */
  _policyTick() {
    if (this._closing) return
    this._scheduleTick()
    const now = Date.now()
    for (const [id, rt] of this.rts) {
      const rec = this.recs.get(id)
      const mins = rec?.policy.autoStopMin
      const hook = rec?.game ? this.hooks[rec.game] : null
      if (!mins || rec.rot?.on || !hook?.ping || rt.status !== 'running' || rt.stopping) { rt.emptySince = 0; continue } // rotativo: no se apaga por estar vacío (pasaría el turno en bucle)
      if (rt.online > 0 || rt.players.size > 0) { rt.emptySince = 0; continue }
      if (now - rt.pingAt > this.limits.POLL_MS * 3 + 2000) continue
      if (!rt.emptySince) { rt.emptySince = now; continue }
      if (now - rt.emptySince >= mins * this.limits.MIN_MS) { rt.emptySince = 0; this.emit('autostop', id); this.stop(id).catch(() => {}) }
    }
  }

  /** «Encendido» = el puerto ya está abierto. Los juegos con consola que lo avisa (Minecraft) se fían de ella; el puerto queda de respaldo. */
  _watchReady(id, hook) {
    const rt = this.rts.get(id); const rec = this.recs.get(id)
    const byLog = !!hook?.parseLine && !hook?.CAPS?.readyByPort // `readyByPort`: la plantilla entiende la consola (jugadores) pero se fía del puerto para el encendido
    const t0 = Date.now()
    const tick = async () => {
      if (!rt.child || rt.status !== 'starting') return
      if (!byLog || Date.now() - t0 > 45_000) {
        let up = false
        try { up = await probePort(rec.port, rec.protos, { listening: this._listening }) } catch {}
        if (up && rt.status === 'starting' && rt.child) return this._ready(id)
      }
      if (rt.child && rt.status === 'starting') rt.timers.push(setTimeout(tick, Math.min(1000, this.limits.POLL_MS)))
    }
    rt.timers.push(setTimeout(tick, byLog ? 1000 : 600))
  }

  _pollLoop(id, hook) {
    if (!hook?.ping) return
    const rt = this.rts.get(id); const rec = this.recs.get(id)
    const tick = async () => {
      if (!rt.child) return
      if (rt.status === 'running' && !this._pingBusy.has(id)) {
        this._pingBusy.add(id)
        try {
          const p = await hook.ping(rec.port)
          if (p) rt.pingAt = Date.now()
          if (p && rt.status === 'running' && (p.online !== rt.online || p.max !== rt.max)) { rt.online = p.online; rt.max = p.max; this._changed(id) }
        } catch {} finally { this._pingBusy.delete(id) }
      }
      if (rt.child) rt.timers.push(setTimeout(tick, this.limits.POLL_MS))
    }
    rt.timers.push(setTimeout(tick, Math.min(1500, this.limits.POLL_MS)))
  }

  /** Manda una señal a TODO el grupo del servidor (así un `start.sh` no deja a Java suelto). En Windows se corta el árbol con `taskkill`. */
  _signal(id, signal) {
    const child = this.rts.get(id)?.child
    if (!child) return
    try {
      if (child.pid && process.platform === 'win32') {
        if (signal === 'SIGKILL') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
        else child.kill(signal)
      } else if (child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch { try { child.kill(signal) } catch {} }
  }

  /** Apaga: con el comando de su consola (guarda el mundo) o con una señal; si no hace caso, lo corta. Termina cuando el proceso ya no existe. */
  async stop(id) {
    const rt = this.rts.get(id)
    const rec = this.recs.get(id)
    if (!rt) return null
    if (rt.task) await rt.task.catch(() => {})
    if (!rt.child) return this.view(id)
    if (!rt.stopping) {
      rt.stopping = true; rt.status = 'stopping'; this._changed(id)
      const cmd = catalog(rec.game)?.stop
      if (cmd) { try { rt.child.stdin.write(cmd + '\n') } catch {} } else this._signal(id, 'SIGINT')
      rt.timers.push(
        setTimeout(() => { this.log(`servidor ${id}: no se apaga, se le pide que termine`); this._signal(id, 'SIGTERM') }, this.limits.STOP_MS),
        setTimeout(() => { this.log(`servidor ${id}: no hace caso, se corta`); this._signal(id, 'SIGKILL') }, this.limits.STOP_MS + this.limits.KILL_MS)
      )
    }
    await rt.exited
    return this.view(id)
  }

  /** Quita el servidor de Pchat: lo apaga y lo olvida. Sus archivos (y su mundo) NO se tocan: son de la persona. */
  async remove(id) {
    const rt = this.rts.get(id)
    if (!rt) return false
    await this.stop(id)
    rt.status = 'gone'
    this.recs.delete(id); this.rts.delete(id)
    this._save()
    this.emit('removed', id)
    this.emit('change', id)
    return true
  }

  /** Al cerrar Pchat: apaga todos los servidores con calma (guardan el mundo) y, pasado el plazo, los corta. */
  async shutdown({ graceMs } = {}) {
    this._closing = true
    clearInterval(this._pt)
    const ids = [...this.rts].filter(([, rt]) => rt.child || rt.task).map(([id]) => id)
    const all = Promise.all(ids.map((id) => this.stop(id).catch(() => {})))
    if (graceMs > 0) {
      await Promise.race([all, new Promise((r) => { const t = setTimeout(r, graceMs); t.unref?.() })])
      for (const id of ids) this._signal(id, 'SIGKILL')
    } else await all
  }
}

module.exports = { GameHost, cleanRot, LIMITS, POLICY_DEFAULT, cleanPolicy, cleanAccess, tighten, defaultRamMb, portFree, probePort, cleanName, NO_JAVA }
