'use strict'
// Alojamiento rotativo — el transporte y la vida de cada servidor rotativo en una sala. Sin Electron: lo del sistema (encender, apagar, congelar
// la partida, hacer una copia previa, guardar el registro) llega por `local`, un objeto que le da quien lo usa (gamemain.js en la aplicación,
// uno de mentira en las pruebas).
//
// Qué hace, de dentro a fuera:
//  · hostlease.js decide QUIÉN lo aloja (turno determinista, generaciones, caída, traspaso) y worldsync.js dice QUÉ es el mundo y lo aplica con
//    seguridad; aquí se juntan con la red: mensajes `wr` por la conexión DIRECTA con cada miembro (nunca por el relé: quien recibe se fía de la
//    identidad de la conexión) y los trozos de archivo por tramas binarias de tipo 3 (las del envío directo).
//  · El titular, mientras aloja, hace cada `SNAP_MS` una copia consistente del mundo (con el juego congelado el rato que dura copiarlo) y avisa a
//    los candidatos de que hay una versión nueva; al apagarse hace la última, ya con el juego parado, y suelta el turno. Quien quiere poder
//    alojarlo (el CANDIDATO) trae esa versión cuando su servidor está apagado, la comprueba entera y solo entonces la pasa a su carpeta, con una
//    copia «previa» de lo que había.
//  · Todo está pensado para que NADA ocurra por sorpresa ni se escriba lo que no debe: cada candidato aceptó una vez (con la ventana de
//    confirmación de la aplicación); solo se acepta mundo del titular o de otro candidato conectado directamente, de un miembro y con una
//    petición que hice yo; solo se SIRVE a quien se declaró candidato; todo lo que llega se valida (worldsync.cleanManifest) y no se aplica con
//    el servidor encendido.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Lease, cmpVer, cleanVer, isNoVer, NO_VER } = require('./hostlease')
const W = require('./worldsync')
const { encodeXfer } = require('./frames')
const { stripBidi } = require('./bidi')
const { Bucket } = require('./portproto')

const LIM = Object.freeze({
  MSG_MAX: 96 * 1024, // bytes de un mensaje `wr`
  RATE: 40, BURST: 120, // mensajes por segundo que acepto de una conexión
  BAD_MSGS: 20, MUTE_MS: 60_000,
  SERVE_PER_PEER: 2, SERVE_TOTAL: 4,
  GRANT_MS: 10 * 60_000, // cuánto vale una versión que he ofrecido a alguien
  CHUNK: 256 * 1024,
  STALL_MS: 40_000, // sin avance durante este tiempo, una sincronización se da por perdida
  RETRY_MS: 60_000, // tras un fallo con una persona, no se le vuelve a pedir enseguida
  SNAP_MS: 10 * 60_000, // cada cuánto se copia el mundo mientras se aloja
  START_MS: 5 * 60_000, // cuánto se espera a que el servidor esté listo
  COOLDOWN_MS: 60_000, // tras no poder encenderlo, no se vuelve a intentar enseguida
  PASS_COOL_MS: 30_000, // quien pasa el turno no lo reclama él mismo al instante: es para que lo tome otro
  DRAIN_MS: 90_000, // al irse, cuánto se espera a que los candidatos traigan la última copia
  ANN_MS: 5 * 60_000, KNOWN_TTL: 30 * 60_000, KNOWN_MAX: 20, CANDS_MAX: 64,
  TICK_MS: 1000
})

/** Los plazos de las pruebas solo pueden ser MÁS CORTOS que los reales. */
function tighten(base, over) {
  const out = { ...base }
  if (over && typeof over === 'object') for (const k of Object.keys(base)) if (Number.isFinite(over[k]) && over[k] > 0 && over[k] <= base[k]) out[k] = over[k]
  return Object.freeze(out)
}

const SID = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const isInt = (n, hi = Number.MAX_SAFE_INTEGER) => Number.isInteger(n) && n >= 0 && n <= hi
const bool = (b) => b === true || b === false
const exact = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => k in o)
const cleanName = (s) => stripBidi(String(s ?? '')).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)

/** Un mensaje `wr` ya comprobado (esquema ESTRICTO: claves exactas y rangos), o null. */
function clean(d) {
  if (!d || typeof d !== 'object' || typeof d.k !== 'string' || typeof d.sid !== 'string' || !SID.test(d.sid)) return null
  const k = d.k; const sid = d.sid
  switch (k) {
    case 'ann': {
      if (!exact(d, ['k', 'sid', 'game', 'name', 'size', 'files']) || !W.ROT_GAMES.includes(d.game) || typeof d.name !== 'string' || !isInt(d.size, 2 ** 50) || !isInt(d.files, 1e6)) return null
      return { k, sid, game: d.game, name: cleanName(d.name) || 'Servidor', size: d.size, files: d.files }
    }
    case 'have': {
      if (!exact(d, ['k', 'sid', 'ver', 'ok']) || !bool(d.ok)) return null
      const ver = cleanVer(d.ver)
      return ver ? { k, sid, ver, ok: d.ok } : null
    }
    case 'beat': {
      if (!exact(d, ['k', 'sid', 'gen', 'ver', 'up']) || !isInt(d.gen, 2 ** 40) || d.gen < 1 || !bool(d.up)) return null
      const ver = cleanVer(d.ver)
      return ver ? { k, sid, gen: d.gen, ver, up: d.up } : null
    }
    case 'rel': return exact(d, ['k', 'sid', 'gen', 'pass']) && isInt(d.gen, 2 ** 40) && bool(d.pass) ? { k, sid, gen: d.gen, pass: d.pass } : null
    case 'req': return exact(d, ['k', 'sid']) ? { k, sid } : null
    case 'mget': return exact(d, ['k', 'sid', 'wv']) && typeof d.wv === 'string' && HEX64.test(d.wv) ? { k, sid, wv: d.wv } : null
    case 'mpg': {
      if (!exact(d, ['k', 'sid', 'wv', 'i', 'n', 'files']) || typeof d.wv !== 'string' || !HEX64.test(d.wv) || !isInt(d.n, W.LIMITS.MAX_PAGES) || d.n < 1 || !isInt(d.i, W.LIMITS.MAX_PAGES) || d.i >= d.n) return null
      if (!Array.isArray(d.files) || d.files.length > W.LIMITS.PAGE) return null
      return { k, sid, wv: d.wv, i: d.i, n: d.n, files: d.files }
    }
    case 'mno': return exact(d, ['k', 'sid', 'wv', 'why']) && typeof d.wv === 'string' && HEX64.test(d.wv) && ['none', 'busy', 'old'].includes(d.why) ? { k, sid, wv: d.wv, why: d.why } : null
    case 'fget': return exact(d, ['k', 'sid', 'wv', 'rid', 'p']) && typeof d.wv === 'string' && HEX64.test(d.wv) && typeof d.rid === 'string' && HEX64.test(d.rid) && typeof d.p === 'string' && d.p.length <= W.LIMITS.PATH_MAX ? { k, sid, wv: d.wv, rid: d.rid, p: d.p } : null
    case 'fend': return exact(d, ['k', 'sid', 'rid', 'sha', 'n']) && typeof d.rid === 'string' && HEX64.test(d.rid) && typeof d.sha === 'string' && HEX64.test(d.sha) && isInt(d.n, W.LIMITS.FILE_MAX) ? { k, sid, rid: d.rid, sha: d.sha, n: d.n } : null
    case 'fno': return exact(d, ['k', 'sid', 'rid']) && typeof d.rid === 'string' && HEX64.test(d.rid) ? { k, sid, rid: d.rid } : null
  }
  return null
}

const rnd = (n) => crypto.randomBytes(n).toString('hex')
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })

// ═══════════════════════════════ el centro de la sala ═══════════════════════════════
class RotHub {
  /** @param {object} node el nodo de la sala (`id`, `peers`, `gov`, `banned`, `_pending()`, `_online()`, `emit`, `store.names`) */
  constructor(node, o = {}) {
    this.node = node
    this.limits = tighten(LIM, o.limits)
    this.clock = typeof o.clock === 'function' ? o.clock : Date.now
    this.sessions = new Map() // sid → Rotation
    this.known = new Map() // sid → { sid, game, name, size, files, from: Map(peerId → ts), at } lo que han anunciado los demás
    this.ps = new WeakMap() // conexión → { bucket, bad, muteUntil }
    this._gc = setInterval(() => this._expire(), 60_000)
    this._gc.unref?.()
  }

  emit(ev) { try { this.node.emit('rot', ev) } catch {} }

  // ───────────── comprobaciones comunes ─────────────
  _ready(peer) {
    const n = this.node
    return !!peer && peer.ready === true && !peer.limited && !peer.closed && !peer.ending && n.peers.get(peer.id) === peer && !n._pending()
  }

  _member(id) {
    const n = this.node
    if (id === n.id) return true
    if (n.banned?.has(id)) return false
    const S = n.gov
    if (S?.governed) return S.members.has(id) && !S.expelled.has(id)
    return !!(n.store?.names?.has(id) || n.peers.has(id))
  }

  nameOf(id) { return this.node.store?.names?.get(id)?.name || this.node.peers.get(id)?.name || 'Amigo ' + String(id).slice(0, 4) }

  _ps(peer) {
    let s = this.ps.get(peer)
    if (!s) { s = { bucket: new Bucket(this.limits.RATE, this.limits.BURST, this.clock()), bad: 0, badAt: 0, muteUntil: 0 }; this.ps.set(peer, s) }
    return s
  }

  _bad(peer) {
    const s = this._ps(peer); const t = this.clock()
    if (t - s.badAt > 60_000) { s.bad = 0; s.badAt = t }
    if (++s.bad > this.limits.BAD_MSGS) { s.muteUntil = t + this.limits.MUTE_MS; s.bad = 0 }
  }

  // ───────────── registro de servidores rotativos de ESTE equipo ─────────────
  register(rot) { this.sessions.set(rot.sid, rot) }
  unregister(sid) { this.sessions.delete(sid) }

  /** Lo que llega por la conexión directa con `peer` (`d` = el cuerpo del mensaje `wr`; ya se limitó su tamaño). */
  onMessage(peer, d) {
    if (!this._ready(peer) || !this._member(peer.id)) return
    const s = this._ps(peer); const t = this.clock()
    if (t < s.muteUntil || !s.bucket.take(1, t)) return
    const m = clean(d)
    if (!m) return this._bad(peer)
    if (m.k === 'ann') return this._onAnn(peer, m)
    const rot = this.sessions.get(m.sid)
    if (rot) rot.onMessage(peer, m)
  }

  _onAnn(peer, m) {
    if (this.sessions.has(m.sid) && this.sessions.get(m.sid).on) return // ya es mío
    let k = this.known.get(m.sid)
    const fresh = !k
    if (!k) {
      if (this.known.size >= this.limits.KNOWN_MAX) return
      k = { sid: m.sid, from: new Map() }
      this.known.set(m.sid, k)
    }
    Object.assign(k, { game: m.game, name: m.name, at: this.clock() })
    if (m.size || !k.size) { k.size = m.size; k.files = m.files } // quien aún no tiene copia anuncia 0: no pisa lo que dijo otro
    if (k.from.size < 32 || k.from.has(peer.id)) k.from.set(peer.id, this.clock())
    if (fresh) this.emit({ kind: 'ann', sid: m.sid, game: m.game, name: m.name, from: peer.id })
    else this.emit({ kind: 'change' })
  }

  _expire() {
    const t = this.clock()
    for (const [sid, k] of this.known) {
      for (const [id, at] of k.from) if (t - at > this.limits.KNOWN_TTL) k.from.delete(id)
      if (!k.from.size) this.known.delete(sid)
    }
  }

  /** Alguien ya conectado (miembro): lo que sé de los servidores rotativos se lo cuento. */
  peerJoined(peer) { for (const r of this.sessions.values()) r.peerJoined(peer) }
  peerClosed(peer) { for (const r of this.sessions.values()) r.peerGone(peer.id) }
  /** Cambió quién es miembro (o yo mismo): lo que ya no vale se retira. */
  recheck() { for (const r of this.sessions.values()) r.recheck() }

  /** Trozo de archivo de una sincronización (tramas de tipo 3). Devuelve true si es de las nuestras. */
  onData(peer, id, off, data) {
    for (const r of this.sessions.values()) if (r.ownsData(id)) { r.onData(peer, id, off, data); return true }
    return false
  }

  /** Lo que enseña la interfaz: los anuncios de la sala que aún no he aceptado y mis servidores rotativos. */
  snapshot() {
    return {
      known: [...this.known.values()].filter((k) => !this.sessions.get(k.sid)?.on).map((k) => ({ sid: k.sid, game: k.game, name: k.name, size: k.size, files: k.files, from: [...k.from.keys()].map((id) => ({ id, name: this.nameOf(id) })) })),
      mine: [...this.sessions.values()].map((r) => r.status())
    }
  }

  stop() {
    clearInterval(this._gc)
    for (const r of this.sessions.values()) r.stop()
    this.sessions.clear()
  }
}

// ═══════════════════════════════ un servidor rotativo ═══════════════════════════════
class Rotation {
  /**
   * @param {RotHub} hub
   * @param {object} o
   * @param {string} o.sid
   * @param {boolean} o.origin lo creé yo (puede alojarlo sin haber recibido antes ninguna copia)
   * @param {string} o.game @param {string} o.name
   * @param {object} o.local lo del sistema: { root, game, launchRel, status(), start(), stop(), hot(fn), backup(why), load(), save(patch) }
   * @param {object} [o.lease] plazos del turno (solo pruebas: acortar)
   */
  constructor(hub, o) {
    this.hub = hub
    this.node = hub.node
    this.sid = o.sid
    this.origin = o.origin === true
    this.game = o.game
    this.name = cleanName(o.name) || 'Servidor'
    this.local = o.local
    this.limits = hub.limits
    this.clock = hub.clock
    this.on = false
    const saved = this.local.load?.() || {}
    this.ver = isNoVer(saved.ver) ? NO_VER : cleanVer(saved.ver) || NO_VER
    this.willing = saved.willing !== false
    this.applying = saved.applying === true // se quedó a medias al aplicar una versión: la carpeta puede estar mezclada
    if (this.applying) this.ver = NO_VER // y entonces no se fía de lo que tenía: se vuelve a traer entera
    this.lease = new Lease(this.sid, this.node.id, this.clock(), { ...o.lease, gen: saved.gen })
    this.seen = new Map() // peerId → versión que dijo tener (también de quien ya no está conectado: con una copia más vieja no se enciende)
    this.fails = new Map() // peerId → { n, at } veces seguidas que no pudo darme lo que decía tener
    this.badUntil = new Map() // peerId → hasta cuándo no se cuenta lo que dice (no me dio lo que decía tener)
    this.cands = new Map() // peerId → { ver, ok, at } los que han dicho que pueden alojarlo (conexión directa)
    this.cache = new Map() // ruta → { s, m, h } (worldsync.buildManifest)
    this.serving = null // { ver, manifest, dir } la versión que ofrezco (la última que publiqué o la de mi carpeta apagada)
    this.grants = new Map() // peerId → { wv, manifest, dir, until } lo que le he ofrecido a cada uno
    this.srv = new Map() // rid → { peer } archivos que estoy mandando
    this.sx = null // la sincronización en marcha
    this.retry = new Map() // peerId → hasta cuándo no se le pide
    this.task = null
    this.intent = null // por qué se va a apagar el servidor: 'pass' (pasar el turno) | 'off' (apagar para todos) | 'yield' (perdí el turno)
    this.cooldownUntil = 0
    this.forceSync = false
    this.force = false // la persona confirmó alojarlo aunque la copia que tiene no sea la más reciente
    this.note = null
    this.why = ''
    this.lastSnap = 0
    this.upAt = 0
    this.finalWait = null
  }

  get sidShort() { return this.sid.slice(0, 6) }
  _persist(patch) { try { this.local.save?.(patch) } catch {} }
  _changed() { this.hub.emit({ kind: 'change', sid: this.sid }) }
  _say(note) { this.note = note || null; this._changed() }

  start() {
    if (this.on) return
    this.on = true
    this._savedGen = this.lease.gen
    this.hub.register(this)
    this.local.root && W.cleanStage(this.local.root)
    this._timer = setInterval(() => this._tick().catch(() => {}), this.limits.TICK_MS)
    this._timer.unref?.()
    for (const p of this.node.peers.values()) this.peerJoined(p)
    this._changed()
  }

  stop() {
    if (!this.on) return
    this.on = false
    clearInterval(this._timer)
    this._abortSync('Se paró.')
    for (const x of this.srv.values()) x.stop = true
    this.hub.unregister(this.sid)
    this.local.root && this.sx == null && W.cleanStage(this.local.root)
    if (this.serving?.dir) try { fs.rmSync(this.serving.dir, { recursive: true, force: true }) } catch {}
  }

  // ───────────── mensajes ─────────────
  _send(peer, d) { peer.send({ t: 'wr', d: { ...d, sid: this.sid } }) }
  _targets() { return [...this.node.peers.values()].filter((p) => this.hub._ready(p) && this.hub._member(p.id)) }
  _bcast(d) { for (const p of this._targets()) this._send(p, d) }
  _have() { return { k: 'have', ver: this.ver, ok: this.willing && !this.applying } }
  _beat() { return { k: 'beat', gen: this.lease.gen, ver: this.ver, up: this.local.status() === 'running' } }

  peerJoined(peer) {
    if (!this.on || !this.hub._ready(peer) || !this.hub._member(peer.id)) return
    this._send(peer, { k: 'ann', game: this.game, name: this.name, size: this.serving?.manifest?.total || 0, files: this.serving?.manifest?.files.length || 0 })
    this._send(peer, this._have())
    if (this.lease.mode === 'holding') this._send(peer, this._beat())
  }

  peerGone(id) {
    this.cands.delete(id)
    this.grants.delete(id)
    if (this.sx?.peerId === id) this._abortSync('Se perdió la conexión.')
    this._changed()
  }

  recheck() {
    const now = this.clock()
    for (const id of [...this.cands.keys()]) if (!this.hub._member(id)) { this.cands.delete(id); this.lease.forget(id, now); this.grants.delete(id) }
    if (this.lease.holder && this.lease.holder !== this.node.id && !this.hub._member(this.lease.holder)) this.lease.forget(this.lease.holder, now)
    if (!this.hub._member(this.node.id)) this._abortSync('Ya no eres miembro de la sala.')
    this._changed()
  }

  onMessage(peer, m) {
    if (!this.on) return
    const now = this.clock()
    switch (m.k) {
      case 'have': {
        if (!this.cands.has(peer.id) && this.cands.size >= this.limits.CANDS_MAX) return
        this.cands.set(peer.id, { ver: m.ver, ok: m.ok, at: now })
        this.seen.set(peer.id, m.ver)
        this._changed()
        return
      }
      case 'beat': {
        const r = this.lease.hearBeat(peer.id, { gen: m.gen, ver: m.ver }, now)
        this.cands.set(peer.id, { ver: m.ver, ok: this.cands.get(peer.id)?.ok ?? true, at: now })
        this.seen.set(peer.id, m.ver)
        if (r.yield) this._onYield()
        else if (r.rebuke && this.lease.mode !== 'idle') this._send(peer, this._beat())
        this._changed()
        return
      }
      case 'rel': if (this.lease.hearRelease(peer.id, m, now)) this._changed(); return
      case 'req': this.lease.hearRequest(); this._changed(); return
      case 'mget': return void this._serveManifest(peer, m).catch(() => {})
      case 'fget': return void this._serveFile(peer, m).catch(() => {})
      case 'mpg': return this._onPage(peer, m)
      case 'mno': return this._onNo(peer, m)
      case 'fend': return this._onFend(peer, m)
      case 'fno': return this._onFno(peer, m)
    }
  }

  // ───────────── el turno ─────────────
  _canHost() {
    const now = this.clock()
    if (!this.on || !this.willing || this.applying || this.sx || now < this.cooldownUntil) return false
    if (!this.origin && isNoVer(this.ver)) return false // quien acaba de apuntarse no inventa un mundo nuevo: primero trae el de la sala
    if (this.local.status() !== 'stopped') return false
    if (this.node.policy && this.node.policy('puertos') === false) return false
    return !this.node._pending()
  }

  /** La mejor copia de la que me han hablado y que cuenta: la mía, la del titular y la de cualquiera que siga siendo miembro y no me haya fallado. */
  _best() {
    const now = this.clock()
    let best = this.ver
    for (const [id, v] of this.seen) {
      if (!this.hub._member(id) || (this.badUntil.get(id) || 0) > now) continue
      if (cmpVer(v, best) > 0) best = v
    }
    return best
  }

  _ctx() {
    const n = this.node
    const cands = []
    for (const [id, c] of this.cands) if (c.ok && n.peers.has(id) && this.hub._member(id)) cands.push({ id, ver: c.ver })
    return { direct: (id) => n.peers.has(id), online: (id) => (n._online ? n._online(id) : n.peers.has(id)), cands, myVer: this.ver, canHost: this._canHost(), force: this.force }
  }

  async _tick() {
    if (!this.on) return
    const now = this.clock()
    for (const [id, c] of [...this.cands]) if (!this.node.peers.has(id) && now - c.at > 5 * 60_000) this.cands.delete(id)
    for (const [id, g] of [...this.grants]) if (now > g.until) { this.grants.delete(id); this._gcSnapshots() }
    if (this.sx && now - this.sx.at > this.limits.STALL_MS) this._fail(this.sx.peerId, 'El otro equipo no contesta: lo dejo para luego.')
    this.lease.bestSeen = this._best()
    if (this.lease.gen !== this._savedGen) { this._savedGen = this.lease.gen; this._persist({ gen: this.lease.gen }) }
    // el que crea el servidor rotativo ofrece su mundo desde el primer momento (apagado o encendido), sin esperar a alojarlo
    if (this.origin && isNoVer(this.ver) && !this.task && this.lease.mode === 'idle' && ['stopped', 'running'].includes(this.local.status())) return void this._run(() => this._publish({ final: this.local.status() === 'stopped' }))
    // el servidor se paró (o falló) mientras yo era el titular
    if (this.lease.mode === 'holding' && !this.task && ['stopped', 'error'].includes(this.local.status())) return void this._run(() => this._afterDown())
    if (this.lease.mode === 'holding' && this.local.status() === 'running' && now - this.lastSnap >= this.limits.SNAP_MS && !this.task) this._run(() => this._publish({ final: false }))
    const a = this.lease.tick(now, this._ctx())
    this.why = a.why || this.why
    if (a.do === 'claim') { this._bcast(this._beat()); this._say('Voy a alojarlo yo…') }
    else if (a.do === 'host') this._run(() => this._host())
    else if (a.do === 'beat') this._bcast(this._beat())
    else if (!this.task) this._maybeSync()
    if (a.do !== 'none') this._changed()
  }

  /** Una sola tarea pesada a la vez (encender, publicar, apagar, aplicar). */
  _run(fn) {
    if (this.task) return this.task
    this.task = (async () => { try { await fn() } catch (e) { this._say(String(e?.message || e).slice(0, 200)) } finally { this.task = null; this._changed() } })()
    return this.task
  }

  async _host() {
    const now = this.clock()
    try {
      if (this.local.status() !== 'stopped') throw new Error('El servidor no estaba apagado.')
      if (this.local.root) W.cleanStage(this.local.root)
      this.intent = null
      this.force = false
      this._say('Encendiendo el servidor…')
      await this.local.start()
      const t0 = this.clock()
      while (this.on && this.lease.mode === 'holding' && !this.intent && !['running', 'error', 'stopped'].includes(this.local.status()) && this.clock() - t0 < this.limits.START_MS) await sleep(40)
      if (this.lease.mode !== 'holding') return // mientras arrancaba, otro me ganó
      if (this.local.status() !== 'running') throw new Error(this.intent ? 'Lo paraste mientras arrancaba.' : 'El servidor no llegó a encenderse.')
      this.upAt = this.clock()
      this._say(null)
      this.hub.emit({ kind: 'hosting', sid: this.sid, gen: this.lease.gen })
      await this._publish({ final: false })
      this._bcast(this._beat())
    } catch (e) {
      const cancelled = !!this.intent
      const pass = this.intent !== 'off'
      this.intent = null
      this.cooldownUntil = now + (cancelled ? (pass ? this.limits.PASS_COOL_MS : 0) : this.limits.COOLDOWN_MS)
      const gen = this.lease.release(this.clock(), { pass })
      if (gen) this._bcast({ k: 'rel', gen, pass })
      if (!cancelled) {
        this._say('No pude encenderlo: ' + String(e?.message || e).slice(0, 160))
        this.hub.emit({ kind: 'error', sid: this.sid, error: String(e?.message || e) })
      } else this._say(null)
      try { if (['running', 'starting'].includes(this.local.status())) await this.local.stop() } catch {}
    }
  }

  /** Mientras era titular, otro me ganó el turno: paro lo mío y me pongo al día con lo suyo. */
  _onYield() {
    this.forceSync = true
    this.intent = 'yield'
    this._say('Otra persona ha ganado el turno: dejo de alojarlo.')
    this.hub.emit({ kind: 'conflict', sid: this.sid })
    if (['running', 'starting'].includes(this.local.status())) this._run(async () => { try { await this.local.stop() } catch {} })
  }

  async _afterDown() {
    const holding = this.lease.mode === 'holding'
    const intent = this.intent
    this.intent = null
    if (!holding) return
    const crashed = this.local.status() === 'error'
    try { if (this.local.root && !crashed) await this._publish({ final: true }) } catch (e) { this._say('No pude guardar la última copia: ' + String(e?.message || e).slice(0, 120)) }
    const pass = intent !== 'off'
    if (pass) this.cooldownUntil = this.clock() + this.limits.PASS_COOL_MS // lo pasó para que lo tome otro: no lo reclama él mismo al instante
    const gen = this.lease.release(this.clock(), { pass })
    if (gen) this._bcast({ k: 'rel', gen, pass })
    this.hub.emit({ kind: 'released', sid: this.sid, pass })
  }

  /** Copia consistente del mundo y aviso a los candidatos. Con `final`, el servidor ya está parado: se ofrece la carpeta tal cual. */
  async _publish({ final }) {
    const root = this.local.root
    if (!root || !W.supported(this.game)) return
    const gen = this.lease.gen
    let m
    let dir = null
    if (final) {
      m = await W.buildManifest(root, this.game, { cache: this.cache, launchRel: this.local.launchRel })
    } else {
      dir = path.join(root, W.STAGE, 'snap-' + rnd(4))
      m = await this.local.hot(async () => {
        const live = await W.buildManifest(root, this.game, { cache: this.cache, launchRel: this.local.launchRel })
        if (live.wv === this.ver.wv && this.ver.gen === gen) return null // nada ha cambiado desde la última
        return W.snapshotTo(root, this.game, dir, { cache: this.cache, launchRel: this.local.launchRel })
      })
      this.lastSnap = this.clock()
      if (!m) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} ; return }
    }
    if (m.wv === this.ver.wv && this.ver.gen === gen && this.serving) { if (dir) try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} ; return }
    const seq = this.ver.gen === gen ? this.ver.seq + 1 : 1
    this.ver = { gen, seq, wv: m.wv }
    this._persist({ ver: this.ver })
    const old = this.serving
    this.serving = { ver: this.ver, manifest: { files: m.files, total: m.total, wv: m.wv }, dir }
    if (old?.dir && old.dir !== dir) this._gcSnapshots()
    this._bcast(this._have())
    this._bcast(this._beat())
    this.hub.emit({ kind: 'published', sid: this.sid, ver: this.ver })
    this._changed()
  }

  /** Borra las copias de reparto que ya no se ofrecen a nadie. */
  _gcSnapshots() {
    const root = this.local.root
    if (!root) return
    const base = path.join(root, W.STAGE)
    const inUse = new Set([this.serving?.dir, ...[...this.grants.values()].map((g) => g.dir)].filter(Boolean))
    let list = []
    try { list = fs.readdirSync(base) } catch { return }
    for (const n of list) {
      if (!n.startsWith('snap-')) continue
      const p = path.join(base, n)
      if (!inUse.has(p)) try { fs.rmSync(p, { recursive: true, force: true }) } catch {}
    }
  }

  // ───────────── acciones de la persona ─────────────
  setWilling(b) {
    this.willing = b === true
    this._persist({ willing: this.willing })
    this._bcast(this._have())
    this._changed()
  }

  /**
   * «Encender para jugar»: lo aloja esta persona ahora. Con `force`, aunque haya una copia más reciente que la suya en otro equipo (se pierde lo
   * que esa copia tenga de más). Devuelve `{ok:true}` o `{ok:false, why}` (`held` ya lo aloja otro, `stale` hay una copia más reciente…).
   */
  takeTurn({ force = false } = {}) {
    const now = this.clock()
    if (!this.on) return { ok: false, why: 'off' }
    if (this.lease.mode !== 'idle') return { ok: true }
    const c = { direct: (id) => this.node.peers.has(id), online: (id) => this.node._online?.(id) ?? this.node.peers.has(id) }
    if (this.lease.holder && this.lease.holder !== this.node.id && this.lease._holderAlive(now, c)) return { ok: false, why: 'held', holder: this.lease.holder }
    this.lease.bestSeen = this._best()
    if (!force && cmpVer(this.ver, this.lease.bestSeen) < 0) return { ok: false, why: 'stale', best: this.lease.bestSeen }
    const why = this._whyNot()
    if (why !== 'cannot') return { ok: false, why }
    this.cooldownUntil = 0
    this.force = force
    this.lease.holder = null
    this.lease.stopped = false
    this.lease.wanted = true
    this.lease.freeAt = now
    return { ok: true }
  }

  _whyNot() {
    if (!this.willing) return 'unwilling'
    if (this.applying || this.sx) return 'syncing'
    if (!this.origin && isNoVer(this.ver)) return 'nocopy'
    if (this.local.status() !== 'stopped') return 'busy'
    if (this.clock() < this.cooldownUntil) return 'cooldown'
    if (this.node._pending?.()) return 'pending'
    return 'cannot'
  }

  /** Dejar de alojarlo: `pass` = pasa el turno a otro; sin `pass` se apaga para todos hasta que alguien lo pida. */
  async relinquish({ pass = true } = {}) {
    if (this.lease.mode === 'idle') return false
    this.intent = pass ? 'pass' : 'off'
    if (this.task) await this.task // si estaba encendiéndose o copiando el mundo, que acabe (o falle) primero
    if (this.lease.mode === 'idle') return true // lo que se estaba haciendo ya soltó el turno
    if (['running', 'starting'].includes(this.local.status())) { try { await this.local.stop() } catch {} }
    // `_tick` verá el servidor parado y hará lo demás (última copia y soltar el turno)
    return true
  }

  /** Alguien quiere jugar y lo habían apagado para todos. */
  askUp() { this.lease.hearRequest(); this._bcast({ k: 'req' }); this._changed() }

  /** Al cerrar la aplicación: pasa el turno y espera (poco) a que los candidatos traigan la última copia. */
  async shutdown({ waitMs = this.limits.DRAIN_MS } = {}) {
    if (!this.on) return
    if (this.lease.mode !== 'idle') {
      this.intent = 'pass'
      try { if (['running', 'starting'].includes(this.local.status())) await this.local.stop() } catch {}
      for (let i = 0; i < 100 && this.lease.mode !== 'idle'; i++) { await this._tick().catch(() => {}); if (this.lease.mode !== 'idle') await sleep(100) }
    }
    const until = this.clock() + waitMs
    while (this.clock() < until && this._someoneBehind()) await sleep(200)
    this.stop()
  }

  _someoneBehind() {
    if (!this.serving) return false
    if (this.srv.size) return true
    for (const [id, c] of this.cands) if (c.ok && this.node.peers.has(id) && cmpVer(this.serving.ver, c.ver) > 0) return true
    return false
  }

  // ───────────── servir el mundo ─────────────
  _mayServe(peer) { return this.on && this.hub._ready(peer) && this.hub._member(peer.id) && this.cands.has(peer.id) }

  /** La versión que puedo ofrecer con ese hash: la publicada, o (con el servidor apagado y la carpeta intacta) lo que hay en mi carpeta. */
  async _offerFor(wv) {
    if (this.serving?.manifest.wv === wv) return { manifest: this.serving.manifest, dir: this.serving.dir }
    if (this.local.status() === 'stopped' && this.local.root && !this.applying && !this.sx && this.lease.mode === 'idle') {
      const m = await W.buildManifest(this.local.root, this.game, { cache: this.cache, launchRel: this.local.launchRel })
      if (m.wv === wv) return { manifest: m, dir: null }
    }
    return null
  }

  async _serveManifest(peer, m) {
    if (!this._mayServe(peer)) return
    const offer = await this._offerFor(m.wv)
    if (!offer) return this._send(peer, { k: 'mno', wv: m.wv, why: 'none' })
    const pg = W.pages(offer.manifest)
    this.grants.set(peer.id, { wv: m.wv, manifest: offer.manifest, dir: offer.dir, until: this.clock() + this.limits.GRANT_MS, at: this.clock(), paths: new Map(offer.manifest.files.map((f) => [f.p, f])) })
    for (let i = 0; i < pg.length; i++) this._send(peer, { k: 'mpg', wv: m.wv, i, n: pg.length, files: pg[i] })
  }

  async _serveFile(peer, m) {
    if (!this._mayServe(peer)) return
    const g = this.grants.get(peer.id)
    const no = () => this._send(peer, { k: 'fno', rid: m.rid })
    if (!g || g.wv !== m.wv || this.clock() > g.until) return no()
    const f = g.paths.get(m.p)
    if (!f) { this.hub._bad(peer); return no() }
    const mine = [...this.srv.values()].filter((x) => x.peer === peer).length
    if (mine >= this.limits.SERVE_PER_PEER || this.srv.size >= this.limits.SERVE_TOTAL || this.srv.has(m.rid)) return no()
    const rec = { peer, stop: false }
    this.srv.set(m.rid, rec)
    try {
      let abs
      if (g.dir) abs = path.join(g.dir, W.stageName(f.p))
      else {
        if (this.local.status() !== 'stopped') return no() // la carpeta viva solo se ofrece con el servidor apagado
        abs = W.safeDest(this.local.root, f.p)
      }
      const st = fs.lstatSync(abs)
      if (!st.isFile() || st.size !== f.s) return no()
      const hasher = crypto.createHash('sha256')
      let off = 0
      for await (const chunk of fs.createReadStream(abs, { highWaterMark: this.limits.CHUNK })) {
        if (rec.stop || peer.closed || !this.on) return
        if (!g.dir && this.local.status() !== 'stopped') return no()
        hasher.update(chunk)
        await peer.write(encodeXfer(m.rid, off, chunk))
        off += chunk.length
      }
      if (off !== f.s) return no()
      this._send(peer, { k: 'fend', rid: m.rid, sha: hasher.digest('hex'), n: off })
    } catch { no() } finally { this.srv.delete(m.rid) }
  }

  // ───────────── traer el mundo ─────────────
  /** ¿De quién traer? Del titular si él tiene lo más nuevo; si no, de quien tenga la versión más nueva y esté conectado directamente. */
  _pickSource() {
    const now = this.clock()
    let best = null
    for (const [id, c] of this.cands) {
      if (!this.node.peers.has(id) || !this.hub._member(id) || (this.retry.get(id) || 0) > now) continue
      if (!c.ver.wv) continue
      const newer = cmpVer(c.ver, this.ver) > 0 || (this.forceSync && id === this.lease.holder && c.ver.wv && c.ver.wv !== this.ver.wv)
      if (!newer) continue
      if (!best || cmpVer(c.ver, best.ver) > 0 || (cmpVer(c.ver, best.ver) === 0 && id === this.lease.holder)) best = { id, ver: c.ver }
    }
    return best
  }

  _maybeSync() {
    if (!this.on || this.sx || this.task || !this.local.root || !W.supported(this.game)) return // sincronizar no exige estar dispuesto a alojar: quien no quiere alojar también puede guardar la copia
    if (this.lease.mode !== 'idle' || this.local.status() !== 'stopped') return
    if (!this.hub._member(this.node.id) || this.node._pending()) return
    const src = this._pickSource()
    if (!src) return
    const peer = this.node.peers.get(src.id)
    if (!peer) return
    this.sx = { peerId: src.id, ver: src.ver, wv: src.ver.wv, state: 'manifest', pages: new Map(), n: 0, queue: [], plan: null, cur: null, bytes: 0, total: 0, at: this.clock(), startedAt: this.clock(), doneFiles: 0 }
    this._send(peer, { k: 'mget', wv: src.ver.wv })
    this._changed()
  }

  /** No me dio lo que decía tener: se le deja de pedir un rato y, si insiste, deja de contar para saber cuál es la copia más reciente. */
  _fail(peerId, why) {
    const now = this.clock()
    const f = this.fails.get(peerId)
    const n = f && now - f.at < 10 * 60_000 ? f.n + 1 : 1
    this.fails.set(peerId, { n, at: now })
    if (n >= 2) this.badUntil.set(peerId, now + 10 * 60_000)
    this._abortSync(why)
  }

  _abortSync(why, { retry = true } = {}) {
    const sx = this.sx
    if (!sx) return
    this.sx = null
    try { if (sx.cur?.fd !== undefined) fs.closeSync(sx.cur.fd) } catch {}
    if (retry) this.retry.set(sx.peerId, this.clock() + this.limits.RETRY_MS)
    if (this.local.root && !this.applying) W.cleanStage(this.local.root)
    if (why) this._say(why)
    this._changed()
  }

  _onNo(peer, m) {
    const sx = this.sx
    if (!sx || sx.peerId !== peer.id || sx.state !== 'manifest' || sx.wv !== m.wv) return
    this._fail(peer.id, null)
  }

  _onPage(peer, m) {
    const sx = this.sx
    if (!sx || sx.peerId !== peer.id || sx.state !== 'manifest' || sx.wv !== m.wv) return
    if (sx.n && sx.n !== m.n) return this._abortSync('El otro equipo mandó algo que no cuadra.')
    sx.n = m.n; sx.at = this.clock()
    sx.pages.set(m.i, m.files)
    if (sx.pages.size < sx.n) return
    const files = []
    for (let i = 0; i < sx.n; i++) { const pg = sx.pages.get(i); if (!pg) return this._abortSync('El otro equipo mandó algo que no cuadra.'); files.push(...pg) }
    const manifest = W.cleanManifest(this.game, { files, wv: sx.wv }, { launchRel: this.local.launchRel })
    if (!manifest) { this.hub._bad(peer); return this._fail(peer.id, 'La versión que mandó el otro equipo no es válida.') }
    this._run(() => this._planSync(manifest)).catch(() => {})
  }

  async _planSync(manifest) {
    const sx = this.sx
    if (!sx) return
    const root = this.local.root
    try {
      const local = await W.buildManifest(root, this.game, { cache: this.cache, launchRel: this.local.launchRel })
      if (this.sx !== sx) return
      const d = W.diff(local, manifest)
      sx.manifest = manifest; sx.local = local; sx.d = d
      if (!d.get.length && !d.del.length) return void this._finishSync(null)
      if (!W.enoughSpace(root, Math.ceil(d.bytes * 1.05))) return this._abortSync('No hay sitio en el disco para traer el mundo.', { retry: true })
      sx.stage = W.stageDir(root, manifest.wv)
      W.cleanStage(root, path.basename(sx.stage))
      fs.mkdirSync(sx.stage, { recursive: true })
      sx.queue = [...d.get]
      sx.total = d.bytes; sx.bytes = 0
      sx.state = 'files'
      sx.at = this.clock()
      this._nextFile()
    } catch (e) { this._abortSync('No pude preparar la copia del mundo: ' + String(e?.message || e).slice(0, 100)) }
  }

  _nextFile() {
    const sx = this.sx
    if (!sx) return
    const peer = this.node.peers.get(sx.peerId)
    if (!peer || peer.closed) return this._abortSync('Se perdió la conexión.')
    const f = sx.queue.shift()
    if (!f) return void this._run(() => this._applySync())
    const rid = rnd(32)
    const tmp = path.join(sx.stage, W.stageName(f.p) + '.part')
    let fd
    try { fd = fs.openSync(tmp, 'w', 0o644) } catch { return this._abortSync('No pude escribir en el disco.') }
    sx.cur = { rid, f, fd, tmp, got: 0, hasher: crypto.createHash('sha256') }
    sx.at = this.clock()
    this._send(peer, { k: 'fget', wv: sx.wv, rid, p: f.p })
  }

  ownsData(id) { return !!this.sx?.cur && this.sx.cur.rid === id }

  onData(peer, id, off, data) {
    const sx = this.sx
    const c = sx?.cur
    if (!c || c.rid !== id || sx.peerId !== peer.id) return
    if (off !== c.got || c.got + data.length > c.f.s) return this._abortSync('Llegaron datos que no cuadran.')
    try { fs.writeSync(c.fd, data) } catch { return this._abortSync('No pude escribir en el disco (¿está lleno?).') }
    c.hasher.update(data)
    c.got += data.length
    sx.bytes += data.length
    sx.at = this.clock()
    if (this.clock() - (sx.emitAt || 0) > 500) { sx.emitAt = this.clock(); this._changed() }
  }

  _onFend(peer, m) {
    const sx = this.sx
    const c = sx?.cur
    if (!c || c.rid !== m.rid || sx.peerId !== peer.id) return
    try { fs.closeSync(c.fd); c.fd = undefined } catch {}
    const sha = c.hasher.digest('hex')
    if (c.got !== c.f.s || m.n !== c.f.s || sha !== c.f.h || m.sha !== sha) { this.hub._bad(peer); return this._fail(peer.id, 'Un archivo llegó dañado: se descarta lo traído.') }
    try { fs.renameSync(c.tmp, path.join(sx.stage, W.stageName(c.f.p))) } catch { return this._abortSync('No pude guardar lo recibido.') }
    sx.cur = null
    sx.doneFiles++
    this._nextFile()
  }

  _onFno(peer, m) {
    const sx = this.sx
    if (!sx?.cur || sx.cur.rid !== m.rid || sx.peerId !== peer.id) return
    this._fail(peer.id, 'El otro equipo ya no puede darme esa copia.')
  }

  async _applySync() {
    const sx = this.sx
    if (!sx) return
    if (this.local.status() !== 'stopped') return this._abortSync('Se encendió el servidor mientras traía el mundo: lo dejo para luego.', { retry: false })
    sx.state = 'applying'
    this._changed()
    const root = this.local.root
    try {
      const had = sx.local.files.length > 0
      this.applying = true
      this._persist({ applying: true })
      if (had) await this.local.backup?.('previa')
      if (this.sx !== sx || this.local.status() !== 'stopped') throw new Error('Cambió el servidor mientras se aplicaba.')
      W.applyStage({ root, game: this.game, manifest: sx.manifest, local: sx.local, stage: sx.stage, launchRel: this.local.launchRel })
      this.cache.clear()
      this.applying = false
      this._finishSync(sx.manifest)
    } catch (e) {
      // lo aplicado a medias se da por inconsistente: quedará sin versión y se volverá a traer entero
      this.ver = NO_VER
      this._persist({ ver: NO_VER, applying: true })
      this.sx = null
      this._say('No pude aplicar el mundo: ' + String(e?.message || e).slice(0, 140))
      this.retry.set(sx.peerId, this.clock() + this.limits.RETRY_MS)
    }
  }

  _finishSync(manifest) {
    const sx = this.sx
    this.sx = null
    this.applying = false
    this.forceSync = false
    this.ver = sx.ver
    this.fails.delete(sx.peerId); this.badUntil.delete(sx.peerId)
    this._persist({ ver: this.ver, applying: false })
    if (this.local.root) W.cleanStage(this.local.root)
    this._say(null)
    this.hub.emit({ kind: 'synced', sid: this.sid, ver: this.ver, bytes: sx.bytes })
    this._bcast(this._have())
    this._changed()
  }

  // ───────────── lo que se enseña ─────────────
  status() {
    const now = this.clock()
    const L = this.lease
    const alive = L.holder ? L._holderAlive(now, { direct: (id) => this.node.peers.has(id), online: (id) => this.node._online?.(id) ?? this.node.peers.has(id) }) : false
    const sx = this.sx
    return {
      sid: this.sid, game: this.game, name: this.name, on: this.on, origin: this.origin, willing: this.willing,
      mode: L.mode, holder: L.holder, holderName: L.holder ? (L.holder === this.node.id ? 'tú' : this.hub.nameOf(L.holder)) : null,
      gen: L.gen, ver: this.ver, best: L.bestSeen, alive, stopped: L.stopped && !L.holder,
      hosting: L.mode === 'holding' && this.local.status() === 'running', status: this.local.status(),
      behind: cmpVer(this.ver, L.bestSeen) < 0, nocopy: !this.origin && isNoVer(this.ver),
      cands: [...this.cands].map(([id, c]) => ({ id, name: this.hub.nameOf(id), ok: c.ok, ver: c.ver, behind: cmpVer(c.ver, this.ver) < 0, holder: id === L.holder })),
      sync: sx ? { state: sx.state, bytes: sx.bytes, total: sx.total, from: sx.peerId, fromName: this.hub.nameOf(sx.peerId) } : null,
      applying: this.applying, canHost: this._canHost(), why: this.why, note: this.note, lastSnap: this.lastSnap, cooldown: Math.max(0, this.cooldownUntil - now),
      size: this.serving?.manifest?.total || 0
    }
  }
}

module.exports = { RotHub, Rotation, clean, LIM }
