'use strict'
// El equipo NUEVO que quiere recuperar su cuenta (recovery.js): no tiene identidad ni llaves de sala, así que no puede entrar en ninguna
// sala. Crea una identidad de un solo uso solo para esto y escucha en la DHT con ella; su clave pública (en el «código de recuperación»)
// es lo único que necesita un amigo para CONECTAR con él, y esa conexión queda autenticada por esa clave: nadie puede contestar por el
// equipo nuevo sin su clave privada. Los amigos le van entregando su parte; en cuanto hay suficientes y una abre la copia, se acaba.
//
// Límites (el equipo nuevo está expuesto a cualquiera que tenga el código): pocas conexiones a la vez, un solo mensaje por conexión y
// de tamaño acotado, ritmo de conexiones, duración total de la sesión y nada se guarda hasta que la copia se abre de verdad.
const { EventEmitter } = require('events')
const DHT = require('hyperdht')
const { encodeJSON, Decoder } = require('./frames')
const R = require('./recovery')
const { cleanName } = require('./identity')

const LIMITS = Object.freeze({
  SESSION_MS: 12 * 3600 * 1000, // la sesión dura como mucho esto: tus amigos no tienen por qué estar conectados a la vez, cada uno ayuda cuando puede
  MAX_CONNS: 8, // conexiones a la vez
  CONN_PER_MIN: 20, // conexiones nuevas por minuto
  CONN_MS: 20_000, // cada conexión tiene este tiempo para entregar su mensaje
  MAX_BYTES: 400_000, // bytes que se leen de una conexión (una parte con su copia cabe de sobra)
  MAX_PKGS: 64 // partes que se guardan en total (las demás se descartan)
})

class RecoverySession extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {object} [o.dht] DHT ya creada (pruebas); si no, se crea una con `bootstrap`/`dhtOpts`
   * @param {string[]} [o.bootstrap]
   * @param {object} [o.dhtOpts]
   * @param {Partial<typeof LIMITS>} [o.limits] solo se pueden ACORTAR
   * @param {object[]} [o.packages] partes recibidas en una sesión anterior (se vuelven a validar una a una)
   * @param {string[]} [o.helpers] quiénes ayudaron entonces (solo informativo)
   */
  constructor({ dht = null, bootstrap = undefined, dhtOpts = {}, limits = {}, packages = [], helpers = [] } = {}) {
    super()
    this.injected = !!dht
    this.dht = dht
    this.bootstrap = bootstrap
    this.dhtOpts = dhtOpts
    this.limits = { ...LIMITS }
    for (const [k, v] of Object.entries(limits || {})) if (k in LIMITS && Number.isFinite(v) && v > 0 && v <= LIMITS[k]) this.limits[k] = v
    this.packages = (Array.isArray(packages) ? packages : []).map((p) => R.cleanPackage(p)).filter(Boolean).slice(0, this.limits.MAX_PKGS) // partes recibidas (limpias)
    this.restored = this.packages.length // las que ya traía de una sesión anterior
    this.helpers = (Array.isArray(helpers) ? helpers : []).filter((x) => typeof x === 'string').map((x) => cleanName(x)).filter(Boolean).slice(0, 16) // nombres de quienes han ayudado (informativo: nadie los puede verificar)
    this.conns = new Set()
    this.recent = []
    this.state = 'new' // new → listening → done | closed
    this.result = null
    this.code = null
    this.progress = []
  }

  async start() {
    if (this.state !== 'new') throw new Error('La sesión ya está en marcha.')
    this.keyPair = DHT.keyPair() // clave de UN SOLO USO, solo para esta sesión: no es la identidad de nadie
    if (!this.dht) this.dht = new DHT({ ...(this.bootstrap ? { bootstrap: this.bootstrap } : {}), ...this.dhtOpts })
    this.server = this.dht.createServer({ firewall: () => false }, (conn) => this._onConn(conn))
    await this.server.listen(this.keyPair)
    this.code = R.encodeCode(this.keyPair.publicKey)
    this.state = 'listening'
    this.timer = setTimeout(() => this.stop('timeout'), this.limits.SESSION_MS)
    this.timer.unref?.()
    if (this.packages.length) this._evaluate() // con lo que ya traía quizá baste
    return this.code
  }

  _onConn(conn) {
    if (this.state !== 'listening') return conn.destroy()
    const now = Date.now()
    this.recent = this.recent.filter((t) => now - t < 60_000)
    if (this.conns.size >= this.limits.MAX_CONNS || this.recent.length >= this.limits.CONN_PER_MIN) return conn.destroy()
    this.recent.push(now)
    this.conns.add(conn)
    let bytes = 0
    let answered = false
    const timer = setTimeout(() => conn.destroy(), this.limits.CONN_MS)
    timer.unref?.()
    const reply = (obj) => { try { conn.write(encodeJSON(obj)) } catch {} setTimeout(() => { try { conn.end() } catch {} }, 100).unref?.() }
    const dec = new Decoder((msg) => {
      if (answered) return // un mensaje por conexión
      answered = true
      reply(this._onHelp(msg))
    }, () => {}, () => conn.destroy())
    conn.on('data', (d) => { bytes += d.length; if (bytes > this.limits.MAX_BYTES) return conn.destroy(); dec.push(d) })
    conn.on('error', () => {})
    conn.on('close', () => { clearTimeout(timer); this.conns.delete(conn) })
  }

  /** Lo que entrega un amigo: `{k:'help', pkg, name}`. La respuesta le dice si se ha guardado. */
  _onHelp(msg) {
    if (this.state !== 'listening') return { k: 'no', why: 'cerrado' }
    if (!msg || typeof msg !== 'object' || msg.k !== 'help' || Object.keys(msg).length !== 3 || typeof msg.name !== 'string') return { k: 'no', why: 'formato' }
    const pkg = R.cleanPackage(msg.pkg)
    if (!pkg) return { k: 'no', why: 'formato' }
    if (this.packages.length >= this.limits.MAX_PKGS) return { k: 'no', why: 'lleno' }
    if (!this.packages.some((p) => p.set === pkg.set && p.i === pkg.i && p.share === pkg.share && p.blob === pkg.blob)) this.packages.push(pkg)
    const name = cleanName(msg.name) || 'Alguien'
    if (!this.helpers.includes(name) && this.helpers.length < 16) this.helpers.push(name)
    return { k: 'got', done: this._evaluate() }
  }

  /** ¿Bastan ya las partes que hay? Si sí, termina; si no, cuenta cómo va. */
  _evaluate() {
    const r = R.openPackages(this.packages)
    this.progress = r.ok ? [] : r.progress
    if (r.ok) {
      this.result = r
      this.state = 'done' // ya no se acepta nada más…
      this.emit('done', r)
      setTimeout(() => this.stop('done'), 800).unref?.() // …pero la respuesta al último amigo tiene que salir antes de cerrar las conexiones
      return true
    }
    this.emit('progress', { progress: this.progress, helpers: [...this.helpers] })
    return false
  }

  /** Cierra la sesión (y la DHT si la creó ella). */
  async stop(why = 'closed') {
    if (this.state === 'closed') return
    this.state = 'closed'
    clearTimeout(this.timer)
    for (const c of this.conns) { try { c.destroy() } catch {} }
    this.conns.clear()
    try { await this.server?.close() } catch {}
    if (!this.injected) { try { await this.dht?.destroy() } catch {} }
    this.emit('closed', why)
  }
}

/**
 * Lo que hace un amigo: conecta DIRECTAMENTE con el equipo nuevo (la conexión se autentica con la clave del código: solo ese equipo
 * puede contestar) y le entrega su parte.
 * @param {object} dht la DHT del nodo del amigo
 * @param {Buffer} pub clave pública del equipo nuevo (decodeCode del código)
 * @param {object} pkg la parte (con su copia)
 * @param {string} name cómo se llama el amigo (solo informativo)
 * @returns {Promise<{done:boolean}>}
 */
function sendHelp(dht, pub, pkg, name, { timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = dht.connect(pub)
    let settled = false
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); try { conn.destroy() } catch {} fn(v) }
    const t = setTimeout(() => done(reject, new Error('No se pudo conectar con el equipo nuevo: ¿está abierto y con el código en pantalla?')), timeout)
    const dec = new Decoder((m) => {
      if (m?.k === 'got') done(resolve, { done: m.done === true })
      else done(reject, new Error(m?.k === 'no' ? `El equipo nuevo no la ha aceptado (${String(m.why).slice(0, 20)}).` : 'Respuesta no válida del equipo nuevo.'))
    }, () => {}, () => done(reject, new Error('Respuesta no válida del equipo nuevo.')))
    conn.on('data', (d) => dec.push(d))
    conn.on('error', () => done(reject, new Error('No se pudo conectar con el equipo nuevo.')))
    conn.on('close', () => done(reject, new Error('El equipo nuevo cerró la conexión sin responder.')))
    conn.on('open', () => conn.write(encodeJSON({ k: 'help', pkg, name })))
  })
}

module.exports = { RecoverySession, sendHelp, LIMITS }
