'use strict'
// Aviso del escritorio con botón «Detener» para el control remoto, por el servicio de notificaciones de Linux
// (org.freedesktop.Notifications: GNOME, KDE…) con el cliente D-Bus propio. Lo dibuja el propio escritorio, así que NO depende de
// «siempre encima» ni de atajos globales (que Wayland no da a las aplicaciones): es una vía de parada más, aparte del aviso rojo y del
// permiso del portal. Es un EXTRA: si el escritorio no tiene servicio de notificaciones o no admite botones, no pasa nada.
const { DBus, V } = require('./inject/dbus')

const BUS = 'org.freedesktop.Notifications'
const PATH = '/org/freedesktop/Notifications'

class StopNotice {
  /** @param {{env?:object, onStop:()=>void}} o */
  constructor(o) {
    this.env = o.env || process.env
    this.onStop = o.onStop
    this.bus = null
    this.id = 0
    this.closed = false
  }

  /** Enseña el aviso (crítico: se queda hasta que se cierre). Devuelve false si no se pudo (no es un error). */
  async show({ title, body }) {
    if (process.platform !== 'linux' || !this.env.DBUS_SESSION_BUS_ADDRESS) return false
    try {
      this.bus = await DBus.connect({ address: this.env.DBUS_SESSION_BUS_ADDRESS, timeoutMs: 2500 })
      this.bus.onSignal((m) => {
        if (m.iface === BUS && m.member === 'ActionInvoked' && m.body[0] === this.id && m.body[1] === 'stop' && !this.closed) { try { this.onStop() } catch {} }
      })
      await this.bus.addMatch(`type='signal',interface='${BUS}',member='ActionInvoked'`)
      const r = await this.bus.call({
        destination: BUS, path: PATH, iface: BUS, member: 'Notify', signature: 'susssasa{sv}i', timeoutMs: 3000,
        body: ['HumbleChat', 0, 'dialog-warning', String(title).slice(0, 120), String(body).slice(0, 300), ['stop', 'Detener'],
          { urgency: V('y', 2), resident: V('b', true), 'desktop-entry': V('s', 'humblechat'), category: V('s', 'device') }, 0]
      })
      this.id = r.body[0]
      if (this.closed) this.close()
      return this.id > 0
    } catch { this.close(); return false }
  }

  close() {
    const bus = this.bus; const id = this.id
    this.closed = true
    this.bus = null
    if (!bus) return
    if (id) bus.call({ destination: BUS, path: PATH, iface: BUS, member: 'CloseNotification', signature: 'u', body: [id], timeoutMs: 1500 }).catch(() => {}).finally(() => bus.close())
    else bus.close()
    setTimeout(() => bus.close(), 2000).unref?.()
  }
}

module.exports = { StopNotice }
