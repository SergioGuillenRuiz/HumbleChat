'use strict'
// Qué rutas del disco se pueden ofrecer con «envío directo»: solo las que la persona acaba de elegir (soltar un archivo sobre la ventana,
// que el preload convierte en ruta con `webUtils.getPathForFile`, algo que una página no puede fabricar). Sin esto, cualquier código que
// se colase en la interfaz podría pedir «ofrece /home/…/.ssh/id_ed25519» a quien estuviera conectado.
const path = require('path')

class PathGrants {
  constructor({ ttlMs = 10 * 60 * 1000, max = 50, now = Date.now } = {}) {
    this.ttl = ttlMs
    this.max = max
    this.now = now
    this.map = new Map() // ruta absoluta -> hasta cuándo
  }

  _key(p) { return typeof p === 'string' && p && p.length < 4096 && !p.includes('\0') ? path.resolve(p) : null }

  grant(p) {
    const k = this._key(p)
    if (!k) return false
    this._sweep()
    this.map.set(k, this.now() + this.ttl)
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value)
    return true
  }

  /** ¿Está concedida y vigente? (se puede ofrecer a varias personas mientras dure el plazo) */
  has(p) {
    const k = this._key(p)
    const until = k && this.map.get(k)
    if (!until) return false
    if (until < this.now()) { this.map.delete(k); return false }
    return true
  }

  _sweep() { const t = this.now(); for (const [k, u] of this.map) if (u < t) this.map.delete(k) }
}

module.exports = { PathGrants }
