'use strict'
// Servidores de juego integrados: Pchat monta, arranca y apaga el servidor de un juego (hoy, Minecraft Java) en el equipo de la persona.
// Sin Electron: lo que necesita de fuera llega por parámetros (carpeta de datos, proveedores de juego, cómo conseguir Java, cómo lanzar procesos).
//
// Reglas (a propósito):
//  · Cada juego es un PROVEEDOR (src/core/games/*.js) con un contrato fijo: `prepare` (baja lo necesario, con huella comprobada),
//    `launch` (qué ejecutar), `parseLine` (qué dice su consola) y `ping` (cuánta gente hay). Nada se ejecuta que no salga de un proveedor.
//  · Los procesos se lanzan SIN shell, con argumentos en lista, dentro de la carpeta del servidor. Se apagan con el comando `stop` de su
//    consola (así guardan el mundo) y solo si no hacen caso se cortan a la fuerza.
//  · El servidor solo escucha en 127.0.0.1 (lo fija el proveedor en cada arranque): llegar a él desde fuera es cosa de «Jugar juntos».
//  · Este módulo NO comparte nada con la sala: eso lo hace `src/main/gamemain.js` con la confirmación de la persona.
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { spawn: nodeSpawn } = require('child_process')
const javart = require('./javart')

const LIMITS = Object.freeze({ MAX_SERVERS: 5, MAX_RUNNING: 2, START_MS: 3 * 60_000, STOP_MS: 25_000, KILL_MS: 6_000, POLL_MS: 5_000, LOG_LINES: 300, LINE_MAX: 300 })
const NAME_MAX = 40

/** Los límites de las pruebas solo pueden ACORTAR plazos y topes. */
function tighten(base, over) {
  const out = { ...base }
  if (over && typeof over === 'object') for (const k of Object.keys(base)) if (Number.isFinite(over[k]) && over[k] > 0 && over[k] <= base[k]) out[k] = over[k]
  return Object.freeze(out)
}

const clampInt = (v, lo, hi, dflt) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : dflt)
const cleanName = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX)
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')

/** Memoria por defecto para el juego: un cuarto de la del equipo, entre 1 y 4 GB, en pasos de 512 MB. */
function defaultRamMb(totalBytes = os.totalmem()) {
  return Math.min(4096, Math.max(1024, Math.floor((totalBytes / 1048576) * 0.25 / 512) * 512))
}

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer()
  s.once('error', () => resolve(false))
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
})

/** Un error de descarga o de arranque, dicho para una persona (no para un programador). */
function friendly(e) {
  const code = e?.code
  const msg = String(e?.message || e || 'Error desconocido')
  if (e?.name === 'DownloadError') {
    if (code === 'net' || code === 'timeout') return 'No hay conexión con los servidores de descarga. Comprueba tu internet y vuelve a intentarlo.'
    if (code === 'hash' || code === 'size') return 'Lo descargado no coincide con lo oficial, así que se ha descartado. Vuelve a intentarlo; si se repite, puede que alguien esté manipulando tu conexión.'
    if (code === 'abort') return 'Cancelado.'
  }
  return msg.slice(0, 300)
}

class GameHost extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir carpeta de datos (servers.json, servers/<id>, runtimes)
   * @param {Record<string, any>} o.providers proveedores por id de juego
   * @param {(m:string)=>void} [o.log]
   * @param {object} [o.env]
   * @param {object} [o.limits] solo pruebas: acorta plazos
   * @param {Function} [o.ensureJava] (major, {runtimesDir,onStep,signal}) → {file}
   * @param {Function} [o.findJava]
   * @param {Function} [o.spawn]
   */
  constructor(o) {
    super()
    this.dir = o.dir
    this.providers = o.providers || {}
    this.log = o.log || (() => {})
    this.env = o.env || process.env
    this.limits = tighten(LIMITS, o.limits)
    this._ensureJava = o.ensureJava || ((major, x) => javart.ensureJava(major, { ...x, env: this.env }))
    this._findJava = o.findJava || ((major, x) => javart.findJava(major, { ...x, env: this.env }))
    this._spawn = o.spawn || nodeSpawn
    this.recs = new Map()
    this.rts = new Map()
    this._pingBusy = new Set()
    this._load()
  }

  // ───────────── Registro en disco ─────────────
  get _file() { return path.join(this.dir, 'servers.json') }
  _serverDir(id) { return path.join(this.dir, 'servers', id) }
  get _runtimes() { return path.join(this.dir, 'runtimes') }

  _load() {
    let data = null
    try { data = JSON.parse(fs.readFileSync(this._file, 'utf8')) } catch {}
    for (const r of Array.isArray(data?.servers) ? data.servers : []) {
      const prov = this.providers[r?.game]
      if (!prov || typeof r.id !== 'string' || !/^[0-9a-f]{12}$/.test(r.id) || this.recs.has(r.id)) continue
      const rec = {
        id: r.id, game: r.game, name: cleanName(r.name) || prov.name, version: typeof r.version === 'string' ? r.version.slice(0, 32) : 'latest',
        jarVersion: typeof r.jarVersion === 'string' ? r.jarVersion.slice(0, 32) : null, javaMajor: Number.isInteger(r.javaMajor) ? r.javaMajor : null,
        prepared: r.prepared === true, eula: r.eula === true,
        ramMb: clampInt(r.ramMb, 512, 65536, defaultRamMb()), maxPlayers: clampInt(r.maxPlayers, 1, 100, 10),
        port: clampInt(r.port, 1024, 65535, prov.defaultPort), room: typeof r.room === 'string' ? r.room.slice(0, 80) : null,
        open: r.open === true, consented: r.consented === true, createdAt: Number(r.createdAt) || Date.now()
      }
      this.recs.set(rec.id, rec)
      this.rts.set(rec.id, this._newRt('stopped'))
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const tmp = this._file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, servers: [...this.recs.values()] }, null, 1))
      fs.renameSync(tmp, this._file)
    } catch (e) { this.log('servidores: no se pudo guardar el registro: ' + e.message) }
  }

  _newRt(status) {
    return { status, step: null, progress: null, error: null, note: null, players: new Set(), online: 0, max: 0, logs: [], child: null, abort: null, task: null, exited: null, stopping: false, failWhy: null, startedAt: 0, timers: [] }
  }

  _changed(id) { this.emit('change', id) }

  // ───────────── Lo que se enseña ─────────────
  view(id) {
    const rec = this.recs.get(id)
    const rt = this.rts.get(id)
    if (!rec || !rt) return null
    const prov = this.providers[rec.game]
    return {
      id, game: rec.game, gameName: prov.name, name: rec.name, version: rec.jarVersion || (rec.version === 'latest' ? null : rec.version),
      port: rec.port, ramMb: rec.ramMb, maxPlayers: rec.maxPlayers, open: rec.open, consented: rec.consented, room: rec.room, createdAt: rec.createdAt,
      status: rt.status, step: rt.step, stepVersion: rt.stepVersion || null, progress: rt.progress, error: rt.error, note: rt.note,
      players: [...rt.players], online: rt.online, max: rt.max || rec.maxPlayers, startedAt: rt.startedAt || null, tip: prov.tip || null, protos: prov.protos
    }
  }

  list() { return [...this.recs.keys()].map((id) => this.view(id)) }
  games() { return Object.values(this.providers).map((p) => ({ id: p.id, name: p.name, eulaUrl: p.eulaUrl || null, defaultPort: p.defaultPort, tip: p.tip || null })) }
  get(id) { return this.recs.get(id) || null }
  /** Puertos que usan los servidores de Pchat que no están apagados (para no «descubrirlos» como si fueran ajenos). */
  managedPorts() { const out = new Set(); for (const [id, rec] of this.recs) if (this.rts.get(id)?.status !== 'stopped') out.add(rec.port); return out }
  allPorts() { return new Set([...this.recs.values()].map((r) => r.port)) }

  logs(id) { return this.rts.get(id)?.logs.slice() || [] }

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

  // ───────────── Crear, preparar, encender, apagar ─────────────
  async _pickPort(prov, want, skip) {
    const used = new Set([...this.recs.values()].map((r) => r.port))
    let p = Number.isInteger(want) && want >= 1024 && want <= 65535 ? want : prov.defaultPort
    for (let i = 0; i < 60 && p <= 65535; i++, p++) {
      if (used.has(p) && p !== skip) continue
      if (await portFree(p)) return p
    }
    throw new Error('No he encontrado un puerto libre para el servidor.')
  }

  /**
   * Crea un servidor y empieza a prepararlo (y a encenderlo, salvo `start:false`). Devuelve enseguida: el avance llega por `change`.
   * @param {{game:string, name?:string, eula:boolean, version?:string, ramMb?:number, maxPlayers?:number, port?:number, room?:string|null, open?:boolean, start?:boolean}} o
   */
  async create(o = {}) {
    const prov = this.providers[o.game]
    if (!prov) throw new Error('Ese juego aún no está disponible.')
    if (this.recs.size >= this.limits.MAX_SERVERS) throw new Error(`Ya tienes ${this.recs.size} servidores: quita alguno antes de crear otro.`)
    if (o.eula !== true) throw new Error(`Para tener un servidor de ${prov.name} hay que aceptar sus condiciones de uso (EULA).`)
    const name = cleanName(o.name)
    if (!name) throw new Error('Ponle un nombre al servidor.')
    if (o.version && !(prov.isVersion?.(o.version) ?? true)) throw new Error('Esa versión no es válida.')
    const id = crypto.randomBytes(6).toString('hex')
    const rec = {
      id, game: prov.id, name, version: o.version && o.version !== 'latest' ? o.version : 'latest', jarVersion: null, javaMajor: null, prepared: false, eula: true,
      ramMb: clampInt(o.ramMb, 512, 65536, defaultRamMb()), maxPlayers: clampInt(o.maxPlayers, 1, 100, 10),
      port: await this._pickPort(prov, o.port), room: typeof o.room === 'string' ? o.room.slice(0, 80) : null,
      open: o.open === true, consented: false, createdAt: Date.now()
    }
    this.recs.set(id, rec)
    this.rts.set(id, this._newRt('preparing'))
    this._save()
    this._changed(id)
    this._run(id, { start: o.start !== false })
    return this.view(id)
  }

  /** Encender (si falta algo por bajar, lo baja antes). */
  async start(id) {
    const rt = this.rts.get(id)
    if (!rt) throw new Error('Ese servidor ya no existe.')
    if (rt.status === 'running' || rt.status === 'starting') return this.view(id)
    if (rt.status === 'preparing') throw new Error('Se está preparando: espera a que termine.')
    if (rt.status === 'stopping') throw new Error('Se está apagando: espera un momento.')
    const running = [...this.rts.values()].filter((r) => r.status === 'running' || r.status === 'starting').length
    if (running >= this.limits.MAX_RUNNING) throw new Error(`Ya tienes ${running} servidores encendidos: apaga uno antes.`)
    rt.error = null; rt.note = null
    this._run(id, { start: true })
    return this.view(id)
  }

  /** Prepara (si hace falta) y enciende. Nunca lanza: el resultado queda en el estado del servidor. */
  _run(id, { start }) {
    const rt = this.rts.get(id)
    rt.task = (async () => {
      try {
        if (!(await this._isReady(id))) await this._prepare(id)
        if (start && rt.status !== 'error' && rt.status !== 'gone') await this._launch(id)
        else if (rt.status === 'preparing') { rt.status = 'stopped'; rt.step = null; rt.progress = null }
      } catch (e) {
        this.log(`servidor ${id}: ${e.message}`)
        rt.status = 'error'; rt.error = friendly(e); rt.step = null; rt.progress = null
      } finally { rt.task = null; this._changed(id) }
    })()
    return rt.task
  }

  async _isReady(id) {
    const rec = this.recs.get(id)
    if (!rec.prepared) return false
    if (!fs.existsSync(path.join(this._serverDir(id), 'server.jar')) && this.providers[rec.game].needsJar !== false) return false
    return true
  }

  async _prepare(id) {
    const rec = this.recs.get(id); const rt = this.rts.get(id); const prov = this.providers[rec.game]
    rt.status = 'preparing'; rt.error = null; rt.stepVersion = null; rt.abort = new AbortController(); this._changed(id)
    const onStep = (s) => { rt.step = s.step; rt.progress = s.total ? { done: s.done || 0, total: s.total } : null; if (s.version) rt.note = null; rt.stepVersion = s.version || rt.stepVersion; this._changed(id) }
    try {
      const r = await prov.prepare(rec, { dir: this._serverDir(id), onStep, signal: rt.abort.signal })
      if (r.java) await this._ensureJava(r.java, { runtimesDir: this._runtimes, onStep, signal: rt.abort.signal })
      rec.jarVersion = r.version; rec.javaMajor = r.java || null; rec.prepared = true
      this._save()
      rt.step = null; rt.progress = null
    } finally { rt.abort = null }
  }

  /** Cancela lo que se está bajando. */
  cancel(id) { const rt = this.rts.get(id); if (rt?.abort) { rt.abort.abort(); return true } return false }

  async _launch(id) {
    const rec = this.recs.get(id); const rt = this.rts.get(id); const prov = this.providers[rec.game]
    if (!(await portFree(rec.port))) {
      const old = rec.port
      rec.port = await this._pickPort(prov, rec.port + 1, rec.port)
      rt.note = `El puerto ${old} estaba ocupado: ahora usa el ${rec.port}.`
      this._save()
    }
    let java = null
    if (rec.javaMajor) {
      java = await this._findJava(rec.javaMajor, { runtimesDir: this._runtimes })
      if (!java) { await this._prepare(id); java = await this._findJava(rec.javaMajor, { runtimesDir: this._runtimes }) }
      if (!java) throw new Error('No encuentro Java para arrancar el servidor.')
    }
    const l = prov.launch(rec, { java: java?.file || null, dir: this._serverDir(id) })
    rt.status = 'starting'; rt.step = null; rt.progress = null; rt.players = new Set(); rt.online = 0; rt.max = 0
    rt.stopping = false; rt.failWhy = null; rt.startedAt = Date.now(); rt.logs = []
    this._changed(id)
    const child = this._spawn(l.cmd, l.args, { cwd: l.cwd, env: { ...this.env, ...(l.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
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
        if (rt.status === 'gone') { /* quitado: no se toca */ } else if (err) { rt.status = 'error'; rt.error = 'No se pudo arrancar el servidor: ' + (err.code === 'ENOENT' ? 'no encuentro el programa.' : err.message) } else if (rt.stopping || code === 0) { rt.status = 'stopped'; rt.error = null } else {
          rt.status = 'error'
          rt.error = { port: `El puerto ${rec.port} está ocupado por otro programa.`, eula: 'Falta aceptar el EULA.', java: 'Este Java es demasiado viejo para esta versión.', memory: 'Se quedó sin memoria: dale más en «Avanzado».', timeout: 'No ha terminado de arrancar a tiempo.' }[rt.failWhy] || `El servidor se cerró solo (código ${code ?? sig}). Mira el registro.`
        }
        rt.online = 0; rt.players = new Set()
        this.log(`servidor ${id}: terminó (${err ? err.message : code ?? sig})`)
        if (wasRunning) this.emit('down', id)
        this._changed(id)
        resolve()
      }
      child.once('error', (e) => fin(null, null, e))
      child.once('exit', (code, sig) => fin(code, sig, null))
    })
    this._pipeLines(id, child.stdout)
    this._pipeLines(id, child.stderr)
    child.stdin.on('error', () => {})
    rt.timers.push(setTimeout(() => {
      if (rt.status === 'starting') { rt.failWhy = 'timeout'; this._kill(id) }
    }, this.limits.START_MS))
    this._pollLoop(id)
  }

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

  _onLine(id, rt, line) {
    rt.logs.push(line)
    if (rt.logs.length > this.limits.LOG_LINES) rt.logs.splice(0, rt.logs.length - this.limits.LOG_LINES)
    const prov = this.providers[this.recs.get(id)?.game]
    const ev = prov?.parseLine?.(line)
    if (!ev) return
    if (ev.e === 'ready' && rt.status === 'starting') { rt.status = 'running'; this.emit('ready', id); this._changed(id) }
    else if (ev.e === 'join') { rt.players.add(ev.name); rt.online = Math.max(rt.online, rt.players.size); this._changed(id) }
    else if (ev.e === 'leave') { rt.players.delete(ev.name); rt.online = rt.players.size; this._changed(id) }
    else if (ev.e === 'failed') rt.failWhy = ev.why
  }

  _pollLoop(id) {
    const rt = this.rts.get(id)
    const rec = this.recs.get(id)
    const prov = this.providers[rec.game]
    const tick = async () => {
      if (!rt.child) return
      if (rt.status === 'running' && prov.ping && !this._pingBusy.has(id)) {
        this._pingBusy.add(id)
        try {
          const p = await prov.ping(rec.port)
          if (p && rt.status === 'running') {
            if (p.online !== rt.online || p.max !== rt.max) { rt.online = p.online; rt.max = p.max; this._changed(id) }
          }
        } catch {} finally { this._pingBusy.delete(id) }
      }
      if (rt.child) rt.timers.push(setTimeout(tick, this.limits.POLL_MS))
    }
    rt.timers.push(setTimeout(tick, Math.min(1500, this.limits.POLL_MS)))
  }

  _kill(id, signal) { const rt = this.rts.get(id); try { rt?.child?.kill(signal) } catch {} }

  /** Apaga con el comando `stop` (guarda el mundo); si no hace caso, lo corta. Termina cuando el proceso ya no existe. */
  async stop(id) {
    const rt = this.rts.get(id)
    if (!rt) return null
    if (rt.status === 'preparing') { this.cancel(id); await rt.task; return this.view(id) }
    if (!rt.child) return this.view(id)
    if (!rt.stopping) {
      rt.stopping = true; rt.status = 'stopping'; this._changed(id)
      try { rt.child.stdin.write('stop\n') } catch {}
      const t1 = setTimeout(() => { this.log(`servidor ${id}: no se apaga, se corta`); this._kill(id) }, this.limits.STOP_MS)
      const t2 = setTimeout(() => this._kill(id, 'SIGKILL'), this.limits.STOP_MS + this.limits.KILL_MS)
      rt.timers.push(t1, t2)
    }
    await rt.exited
    return this.view(id)
  }

  /** Quita el servidor: lo apaga y borra su carpeta (mundo incluido). */
  async remove(id, { keepFiles = false } = {}) {
    const rt = this.rts.get(id)
    if (!rt) return false
    rt.status === 'preparing' ? (this.cancel(id), await rt.task) : await this.stop(id)
    rt.status = 'gone'
    this.recs.delete(id); this.rts.delete(id)
    this._save()
    if (!keepFiles) await fs.promises.rm(this._serverDir(id), { recursive: true, force: true }).catch((e) => this.log('servidores: no se pudo borrar la carpeta: ' + e.message))
    this.emit('removed', id)
    this.emit('change', id)
    return true
  }

  /** Al cerrar Pchat: apaga todos los servidores con calma (guardan el mundo) y, pasado el plazo, los corta. */
  async shutdown({ graceMs } = {}) {
    const ids = [...this.rts].filter(([, rt]) => rt.child || rt.status === 'preparing').map(([id]) => id)
    const all = Promise.all(ids.map((id) => this.stop(id).catch(() => {})))
    if (graceMs > 0) {
      await Promise.race([all, new Promise((r) => { const t = setTimeout(r, graceMs); t.unref?.() })])
      for (const id of ids) this._kill(id, 'SIGKILL')
    } else await all
  }
}

module.exports = { GameHost, LIMITS, tighten, defaultRamMb, portFree, friendly, cleanName }
