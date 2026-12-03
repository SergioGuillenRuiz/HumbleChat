'use strict'
// Latencias entre los miembros de la sala, para recomendar QUIÉN debería alojar una partida (renderer/hostpicklogic.js).
//
// Cada equipo mide su latencia con cada amigo conectado enviándole un «ping» por la propia conexión directa (la misma por la que irá
// el juego compartido), y cuenta a los demás lo que mide (`t`: su tabla). Nadie manda nada que no sea un número de milisegundos.
//   p {n}   ping (n = número al azar)      r {n}   respuesta (el mismo n)
//   t {rtt:{amigo: ms}, load?}   mi tabla de latencias (y, si lo permito, cuánta carga lleva mi equipo, 0..100)
//
// Lo que cuenta cada uno es DECLARATIVO: un equipo modificado podría mentir. Por eso solo se usa como recomendación (hostpicklogic.js
// se fía de lo más pesimista que digan los DOS extremos de cada enlace) y nunca para decidir nada por nadie.
const crypto = require('crypto')

const HEX64 = /^[0-9a-f]{64}$/
const { performance } = require('perf_hooks')
const mono = () => performance.now() // milisegundos con decimales: una latencia de red local de 0,4 ms no puede salir «0»

const LIMITS = Object.freeze({
  PING_MS: 6000, // cada cuánto se mide con cada amigo
  TABLE_MS: 15000, // cada cuánto se cuenta la tabla
  KEEP: 7, // muestras que se guardan por amigo (se usa la mediana: un pico suelto no cuenta)
  MIN_SAMPLES: 3, // hasta tener al menos estas muestras no se da ninguna medida: la primera, con la aplicación aún arrancando, puede salir muy inflada
  MAX_AGE_MS: 90_000, // una muestra o una tabla más vieja que esto se olvida
  MAX_RTT_MS: 10_000, // más que esto no es una latencia, es un corte
  MAX_TABLE: 64, // entradas de una tabla
  PENDING: 8, // pings sin responder por amigo
  PING_PER_SEC: 5 // pings que se contestan por segundo y amigo
})

const isMs = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 60_000

/** Una tabla recibida → `{ rtt: Map(id -> ms), load }` limpia, o null. Nunca lanza. */
function cleanTable(m) {
  try {
    if (!m || typeof m !== 'object' || Array.isArray(m.rtt) || !m.rtt || typeof m.rtt !== 'object') return null
    const keys = Object.keys(m.rtt)
    if (keys.length > LIMITS.MAX_TABLE) return null
    const rtt = new Map()
    for (const k of keys) {
      if (!HEX64.test(k)) return null
      if (!isMs(m.rtt[k])) return null
      rtt.set(k, Math.round(m.rtt[k] * 10) / 10)
    }
    let load = null
    if ('load' in m) { if (!(typeof m.load === 'number' && Number.isFinite(m.load) && m.load >= 0 && m.load <= 100)) return null; load = Math.round(m.load) }
    return { rtt, load }
  } catch { return null }
}

class Latency {
  /** @param {import('./node').ChatNode} node */
  constructor(node) {
    this.node = node
    this.limits = LIMITS
    this.share = true // ¿cuento mi tabla a los demás? (ajuste de la persona)
    this.load = () => null // la aplicación lo sustituye: carga del equipo 0..100 (o null si no se sabe)
    this.samples = new Map() // amigo -> [{ at, ms }]
    this.pending = new Map() // amigo -> Map(n -> instante del ping)
    this.reports = new Map() // amigo -> { at, rtt: Map, load }
    this.bucket = new Map() // amigo -> { t, n } ritmo de pings que se contestan
    this.tableAt = 0
    this.timer = null
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), this.limits.PING_MS)
    this.timer.unref?.()
    setTimeout(() => this.tick(), 1500).unref?.() // las primeras medidas, enseguida
  }

  stop() { clearInterval(this.timer); this.timer = null }

  _peers() { return [...this.node.peers.values()].filter((p) => p.ready && !p.limited && !p.closed && !p.ending) }

  tick() {
    if (this.node.stopped || this.node._pending()) return
    const t = mono()
    for (const peer of this._peers()) this.ping(peer, t)
    const mine = this.mine()
    if (this.share && Object.keys(mine).length && t - this.tableAt >= this.limits.TABLE_MS) { // sin ninguna medida aún no hay nada que contar
      this.tableAt = t
      const msg = { t: 'lat', k: 't', rtt: mine, ...(this._load() === null ? {} : { load: this._load() }) }
      for (const peer of this._peers()) peer.send(msg)
    }
    for (const [id, r] of this.reports) if (t - r.at > this.limits.MAX_AGE_MS) this.reports.delete(id)
  }

  _load() { try { const v = this.load(); return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null } catch { return null } }

  ping(peer, t = mono()) {
    let pend = this.pending.get(peer.id)
    if (!pend) this.pending.set(peer.id, (pend = new Map()))
    for (const [n, at] of pend) if (t - at > 15_000) pend.delete(n) // sin respuesta: se olvida
    if (pend.size >= this.limits.PENDING) return
    const n = crypto.randomInt(1, 2 ** 31)
    pend.set(n, t)
    peer.send({ t: 'lat', k: 'p', n })
  }

  /** Un mensaje `lat` de un miembro. */
  onMessage(peer, m) {
    if (this.node.stopped || !m || typeof m !== 'object' || peer.limited || !peer.ready || this.node._pending()) return
    switch (m.k) {
      case 'p': {
        if (!Number.isInteger(m.n) || m.n < 1 || m.n >= 2 ** 31) return
        const t = mono()
        const b = this.bucket.get(peer.id) || { t, n: 0 }
        if (t - b.t > 1000) { b.t = t; b.n = 0 }
        this.bucket.set(peer.id, b)
        if (++b.n > this.limits.PING_PER_SEC) return
        peer.send({ t: 'lat', k: 'r', n: m.n })
        return
      }
      case 'r': {
        const pend = this.pending.get(peer.id)
        const at = Number.isInteger(m.n) ? pend?.get(m.n) : undefined
        if (at === undefined) return // una respuesta que nadie pidió (o repetida)
        pend.delete(m.n)
        const ms = mono() - at
        if (ms < 0 || ms > this.limits.MAX_RTT_MS) return
        const list = this.samples.get(peer.id) || []
        list.push({ at: mono(), ms })
        while (list.length > this.limits.KEEP) list.shift()
        this.samples.set(peer.id, list)
        return
      }
      case 't': {
        const t = cleanTable(m)
        if (t) this.reports.set(peer.id, { at: mono(), ...t })
        return
      }
    }
  }

  /** Un miembro acaba de conectar: tres pings seguidos para tener una medida fiable en pocos segundos en vez de esperar al ritmo normal. */
  peerJoined(peer) {
    for (const wait of [400, 900, 1400]) {
      const t = setTimeout(() => { if (!this.node.stopped && this.node.peers.get(peer.id) === peer && !peer.closed) this.ping(peer) }, wait)
      t.unref?.()
    }
  }

  peerGone(id) {
    this.samples.delete(id)
    this.pending.delete(id)
    this.reports.delete(id)
    this.bucket.delete(id)
  }

  /** Mi latencia con cada amigo (mediana de las últimas muestras, en ms), solo de los conectados ahora. */
  mine() {
    const t = mono()
    const out = {}
    for (const peer of this._peers()) {
      const list = (this.samples.get(peer.id) || []).filter((s) => t - s.at <= this.limits.MAX_AGE_MS).map((s) => s.ms).sort((a, b) => a - b)
      if (list.length >= this.limits.MIN_SAMPLES) out[peer.id] = Math.round(list[Math.floor(list.length / 2)] * 10) / 10
    }
    return out
  }

  /** Lo que enseña la interfaz: mi tabla y las que me han contado los demás (solo de los que siguen conectados). */
  view() {
    const t = mono()
    const reports = []
    for (const [id, r] of this.reports) {
      if (t - r.at > this.limits.MAX_AGE_MS || !this.node.peers.has(id)) continue
      reports.push({ id, rtt: Object.fromEntries(r.rtt), load: r.load })
    }
    return { me: this.node.id, mine: this.mine(), load: this._load(), reports }
  }
}

module.exports = { Latency, cleanTable, LIMITS, isMs }
