'use strict'
// Control remoto de pantalla — el CONTROLADOR (quien ve la pantalla de otro y le pide manejarla).
// Máquina de estados sin Electron ni red, como el anfitrión (remotecontrol.js). No tiene poder por sí misma: solo manda lo que el
// anfitrión le haya concedido con su identificador de sesión, y deja de mandar en cuanto el anfitrión cierra, calla o se desconecta.
const P = require('../core/rcproto')

const HEX64 = /^[0-9a-f]{64}$/
const safe = (fn, dflt) => { try { return fn() } catch { return dflt } }

class RcClient {
  /**
   * @param {object} d
   * @param {() => number} d.now
   * @param {(info:object) => void} d.emit estado hacia la interfaz: { state: 'idle'|'asking'|'active', host?, why?, clip?, note?, clipGot? }
   * @param {(text:string, host:string) => void} [d.onClipText] el portapapeles que PEDIMOS al anfitrión ha llegado (solo se llama para lo pedido)
   * @param {object} [d.limits]
   */
  constructor(d) {
    this.d = d
    this.L = { ...P.LIMITS }
    if (d.limits) for (const [k, v] of Object.entries(d.limits)) if (Object.hasOwn(this.L, k) && Number.isFinite(v) && v > 0) this.L[k] = Math.min(this.L[k], v)
    this.state = 'idle'
    this.c = null // { host, ctx, rid, sid, seq, since, lastHost, lastHb, bucket, clip, clipLast, clipOps, pull }
  }

  get active() { return this.state === 'active' }
  _emit(info) { safe(() => this.d.emit({ state: this.state, ...info })) }

  /** Pide manejar la pantalla de `hostId` (conexión directa `ctx`: { id, send, connected }). */
  request(hostId, ctx) {
    if (typeof hostId !== 'string' || !HEX64.test(hostId)) return false
    if (this.state !== 'idle') return false
    const rid = P.newRid()
    this.c = { host: hostId, ctx, rid, sid: null, seq: -1, since: this.d.now(), lastHost: this.d.now(), lastHb: 0, bucket: null, clip: false, clipLast: -Infinity, clipOps: 0, pull: 0 }
    this.state = 'asking'
    if (safe(() => ctx.send({ k: 'req', rid }), false) !== true) { this._finish('lost', false); return false }
    this._emit({ host: hostId })
    return true
  }

  /** Mensaje de control de `peerId` (la clave de su conexión, puesta por el nodo). */
  onMessage(peerId, raw, ctx) {
    try {
      const c = this.c
      if (!c || this.state === 'idle') return
      if (peerId !== c.host || ctx?.id !== c.ctx.id) return // solo cuenta lo que dice el anfitrión al que se lo pedimos
      const m = P.cleanMsg(raw)
      if (!m) return
      if (this.state === 'asking') {
        if (m.k === 'ok' && m.rid === c.rid) {
          c.sid = m.sid
          c.lastHost = this.d.now()
          c.bucket = new P.Bucket(this.L.EV_RATE, this.L.EV_BURST, this.d.now())
          c.clip = m.clip === true
          this.state = 'active'
          this._emit({ host: c.host, clip: c.clip })
        } else if (m.k === 'no' && m.rid === c.rid) this._finish(m.why, false)
        return
      }
      // activa: todo lleva el identificador de sesión que dio el anfitrión
      if (m.k === 'hb' || m.k === 'end') {
        if (!P.sidEquals(m.sid, c.sid)) return
        c.lastHost = this.d.now()
        if (m.k === 'end') this._finish(m.why, false)
      } else if (m.k === 'note') {
        if (!P.sidEquals(m.sid, c.sid)) return
        c.lastHost = this.d.now()
        this._emit({ host: c.host, note: m.code })
      } else if (m.k === 'cr') {
        if (!P.sidEquals(m.sid, c.sid)) return
        c.lastHost = this.d.now()
        // Solo se acepta lo que pedimos y dentro de plazo: el anfitrión no puede escribir en nuestro portapapeles por su cuenta
        if (!c.clip || !c.pull || this.d.now() - c.pull > this.L.CLIP_PULL_MS) return
        c.pull = 0
        safe(() => this.d.onClipText?.(m.text, c.host))
        this._emit({ host: c.host, clipGot: m.text.length })
      }
    } catch {}
  }

  /** ¿Se puede ahora una operación de portapapeles? (permitido en esta sesión, sin ir demasiado seguido y con tope) */
  _clipOk() {
    const c = this.c
    const now = this.d.now()
    if (this.state !== 'active' || !c || !c.clip) return false
    if (now - c.clipLast < this.L.CLIP_MIN_MS || c.clipOps >= this.L.CLIP_MAX_OPS) return false
    c.clipLast = now
    c.clipOps++
    return true
  }

  /** Manda mi portapapeles de texto al anfitrión (se pega allí con Ctrl+V). Devuelve true si se envió. */
  clipPush(text) {
    if (!P.cleanMsg({ k: 'cs', sid: '0'.repeat(32), text }) || !this._clipOk()) return false
    return safe(() => this.c.ctx.send({ k: 'cs', sid: this.c.sid, text }), false) === true
  }

  /** Pide el portapapeles de texto del anfitrión: si llega a tiempo, se entrega por `onClipText`. */
  clipPull() {
    if (!this._clipOk()) return false
    this.c.pull = this.d.now()
    return safe(() => this.c.ctx.send({ k: 'cg', sid: this.c.sid }), false) === true
  }

  /** Eventos de ratón y teclado de la interfaz → al anfitrión. Devuelve cuántos se enviaron. */
  input(evs) {
    const c = this.c
    if (this.state !== 'active' || !c || !Array.isArray(evs)) return 0
    const now = this.d.now()
    const clean = []
    for (const e of evs.slice(0, 64)) {
      const ce = P.cleanEvent(e)
      if (!ce) continue
      if (!c.bucket.take(1, now)) continue // lo que sobra se descarta aquí, antes de que lo corte el anfitrión
      clean.push(ce)
    }
    let sent = 0
    for (let i = 0; i < clean.length; i += P.MAX_EVS) {
      const chunk = clean.slice(i, i + P.MAX_EVS)
      if (safe(() => c.ctx.send({ k: 'in', sid: c.sid, seq: ++c.seq, evs: chunk }), false) !== true) { this._finish('lost', false); return sent }
      sent += chunk.length
    }
    return sent
  }

  /** Dejar de controlar (botón, atajo, salir de la llamada…). */
  stop(why = 'stop') {
    if (this.state === 'idle') return
    this._finish(why === 'stop' ? 'stop' : why, true)
  }

  hostGone(hostId, ctxId) { if (this.c && this.c.host === hostId && this.c.ctx.id === ctxId) this._finish('lost', false) }

  tick() {
    const c = this.c
    if (!c) return
    const now = this.d.now()
    if (this.state === 'asking' && now - c.since > this.L.CLIENT_ASK_MS) return this._finish('timeout', false)
    if (this.state !== 'active') return
    if (now - c.lastHost > this.L.CLIENT_DEAD_MS) return this._finish('lost', false)
    if (!safe(() => c.ctx.connected(), false)) return this._finish('lost', false)
    if (now - c.lastHb >= this.L.HB_MS) { c.lastHb = now; safe(() => c.ctx.send({ k: 'hb', sid: c.sid })) }
  }

  _finish(why, notify) {
    const c = this.c
    if (!c) return
    this.c = null
    const was = this.state
    this.state = 'idle'
    if (notify && was === 'active' && c.sid) safe(() => c.ctx.send({ k: 'end', sid: c.sid, why: 'stop' }))
    this._emit({ host: c.host, why })
  }
}

module.exports = { RcClient }
