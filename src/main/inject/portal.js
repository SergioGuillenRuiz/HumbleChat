'use strict'
// Inyección de ratón y teclado en WAYLAND mediante el portal del escritorio (xdg-desktop-portal: org.freedesktop.portal.RemoteDesktop),
// que es la ÚNICA vía que el propio sistema da para esto (KDE Plasma y GNOME). Ventajas de seguridad: el portal enseña SU diálogo de
// permiso (aparte del nuestro), la sesión es de esta aplicación y se puede cerrar desde el indicador del sistema (entonces llega
// «Closed» y aquí todo falla cerrado), y no se guarda ningún permiso (persist_mode = 0).
//
// Secuencia: CreateSession → SelectDevices(teclado+ratón) → ScreenCast.SelectSources(un monitor) → Start (aquí aparece el diálogo del
// sistema) → Notify*. El movimiento absoluto del puntero necesita un «stream» del monitor; sus medidas llegan en la respuesta de Start.
// Contrato común de los inyectores (ver x11.js); aquí las coordenadas de `moveTo` son las del monitor (en píxeles lógicos).
const crypto = require('crypto')
const { DBus, V } = require('./dbus')

const BUS = 'org.freedesktop.portal.Desktop'
const PATH = '/org/freedesktop/portal/desktop'
const RD = 'org.freedesktop.portal.RemoteDesktop'
const SC = 'org.freedesktop.portal.ScreenCast'
const KEYBOARD = 1; const POINTER = 2
const MONITOR = 1
const BTN = [0x110, 0x112, 0x111] // BTN_LEFT, BTN_MIDDLE, BTN_RIGHT (0 izquierdo, 1 central, 2 derecho)
const MAX_NOTCHES = 10
const STEP_MS = 120000 // lo que dura como mucho un paso que espera a una persona (el diálogo del sistema); el anfitrión pone su propio tope

class PortalError extends Error {
  /** @param {'denied'|'error'} code */
  constructor(message, code = 'error') { super(message); this.name = 'PortalError'; this.code = code }
}

const isWayland = (env = process.env) => env.XDG_SESSION_TYPE === 'wayland' || !!env.WAYLAND_DISPLAY

/** ¿Hay una sesión de Wayland con bus de sesión? (si el portal sirve de verdad, lo dice `probe`) */
function available(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return { ok: false, reason: 'no es Linux' }
  if (!isWayland(env)) return { ok: false, reason: 'no es una sesión de Wayland' }
  if (!env.DBUS_SESSION_BUS_ADDRESS) return { ok: false, reason: 'no hay bus de sesión de D-Bus' }
  return { ok: true }
}

/**
 * Pregunta al portal, SIN abrir ninguna sesión ni diálogo, si el escritorio sabe ceder el ratón y el teclado y un monitor.
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function probe(env = process.env) {
  const a = available(env)
  if (!a.ok) return a
  let bus = null
  try {
    bus = await DBus.connect({ address: env.DBUS_SESSION_BUS_ADDRESS, timeoutMs: 3000 })
    const get = async (iface, prop) => (await bus.call({ destination: BUS, path: PATH, iface: 'org.freedesktop.DBus.Properties', member: 'Get', signature: 'ss', body: [iface, prop], timeoutMs: 4000 })).body[0].value
    const dev = await get(RD, 'AvailableDeviceTypes')
    const src = await get(SC, 'AvailableSourceTypes')
    if ((dev & (KEYBOARD | POINTER)) !== (KEYBOARD | POINTER)) return { ok: false, reason: 'tu escritorio no deja manejar a la vez el ratón y el teclado desde una aplicación' }
    if (!(src & MONITOR)) return { ok: false, reason: 'tu escritorio no ofrece compartir un monitor entero a través del portal' }
    return { ok: true }
  } catch (e) {
    const n = e?.dbusName || ''
    if (/ServiceUnknown|NameHasNoOwner|NoReply|Disconnected/.test(n) || /no contestó|no responde|cerr/.test(e?.message || '')) return { ok: false, reason: 'no está funcionando xdg-desktop-portal (hace falta con el paquete de tu escritorio: xdg-desktop-portal-kde o xdg-desktop-portal-gnome)' }
    if (/UnknownInterface|UnknownProperty|UnknownObject|UnknownMethod/.test(n)) return { ok: false, reason: 'tu escritorio no ofrece el control remoto (portal RemoteDesktop): en Hyprland y otros entornos basados en wlroots no existe' }
    return { ok: false, reason: 'no se pudo consultar el portal: ' + String(e?.message || e).slice(0, 120) }
  } finally { try { bus?.close() } catch {} }
}

class PortalInjector {
  /** @param {{env?:object, stepMs?:number}} [o] */
  constructor(o = {}) {
    this.env = o.env || process.env
    this.interactive = true // el portal enseña un diálogo del sistema: hay que dar tiempo a una persona
    this.autorepeat = true // en Wayland repite la tecla quien la recibe, no el compositor
    this.coordSpace = 'stream'
    this.bus = null
    this.session = null
    this.stream = null // { id, x, y, w, h } del monitor cedido
    this.sender = null
    this.closed = false
    this.error = null
    this.waiters = new Map() // ruta de la petición -> { resolve, reject, timer }
    this.stepMs = o.stepMs > 0 ? o.stepMs : STEP_MS // cuánto espera cada paso que depende de una persona
  }

  /** Medidas del monitor cedido (para comprobar que es el que se comparte). */
  geometry() { return this.stream ? { x: this.stream.x, y: this.stream.y, w: this.stream.w, h: this.stream.h } : null }

  async init() {
    const a = available(this.env)
    if (!a.ok) throw new PortalError(a.reason)
    this.bus = await DBus.connect({ address: this.env.DBUS_SESSION_BUS_ADDRESS, timeoutMs: 4000 })
    this.sender = this.bus.name.slice(1).replace(/\./g, '_')
    this.bus.onSignal((m) => this._signal(m))
    try {
      await this.bus.addMatch(`type='signal',interface='org.freedesktop.portal.Request',member='Response',path_namespace='${PATH}/request/${this.sender}'`)
      await this.bus.addMatch(`type='signal',interface='org.freedesktop.portal.Session',member='Closed',path_namespace='${PATH}/session/${this.sender}'`)
      const rnd = () => crypto.randomBytes(8).toString('hex')

      const created = await this._request(RD, 'CreateSession', 'a{sv}', (t) => [{ handle_token: V('s', t), session_handle_token: V('s', 'hcs' + rnd()) }])
      const handle = created.session_handle && String(created.session_handle.value)
      if (!handle || !handle.startsWith(`${PATH}/session/${this.sender}/`) || handle.length > 200) throw new PortalError('el portal devolvió una sesión que no es nuestra')
      this.session = handle

      await this._request(RD, 'SelectDevices', 'oa{sv}', (t) => [handle, { handle_token: V('s', t), types: V('u', KEYBOARD | POINTER), persist_mode: V('u', 0) }])
      await this._request(SC, 'SelectSources', 'oa{sv}', (t) => [handle, { handle_token: V('s', t), types: V('u', MONITOR), multiple: V('b', false), cursor_mode: V('u', 1), persist_mode: V('u', 0) }])
      const started = await this._request(RD, 'Start', 'osa{sv}', (t) => [handle, '', { handle_token: V('s', t) }])

      const devices = started.devices ? Number(started.devices.value) : 0
      if ((devices & (KEYBOARD | POINTER)) !== (KEYBOARD | POINTER)) throw new PortalError('el sistema no concedió el ratón y el teclado')
      const streams = started.streams && started.streams.value
      if (!Array.isArray(streams) || streams.length !== 1) throw new PortalError('el sistema no cedió un único monitor')
      const [id, props] = streams[0]
      const size = props.size && props.size.value
      const pos = (props.position && props.position.value) || [0, 0]
      if (!Number.isInteger(id) || !Array.isArray(size) || !(size[0] > 0 && size[1] > 0 && size[0] < 100000 && size[1] < 100000)) throw new PortalError('el sistema no dijo las medidas del monitor')
      this.stream = { id, x: pos[0] | 0, y: pos[1] | 0, w: size[0], h: size[1] }
    } catch (e) {
      this.close()
      throw e
    }
  }

  // ───────────── Peticiones del portal ─────────────
  /** Una llamada de las que contestan por «Request::Response». Devuelve los resultados; lanza si se rechaza o falla. */
  async _request(iface, member, signature, build) {
    const token = 'hc' + crypto.randomBytes(8).toString('hex')
    const path = `${PATH}/request/${this.sender}/${token}`
    const wait = this._waitFor(path)
    try {
      const reply = await this.bus.call({ destination: BUS, path: PATH, iface, member, signature, body: build(token), timeoutMs: 10000 })
      const real = reply.body[0]
      if (typeof real === 'string' && real !== path) { wait.alias(real) } // portales antiguos: otra ruta
    } catch (e) { wait.cancel(); throw e }
    const { code, results } = await wait.promise
    if (code === 1) throw new PortalError('has cancelado la petición en el diálogo del sistema', 'denied')
    if (code !== 0) throw new PortalError('el sistema rechazó la petición (' + member + ')')
    return results
  }

  _waitFor(path) {
    let entry
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(path); reject(new PortalError('el portal no contestó a tiempo')) }, this.stepMs)
      entry = { resolve, reject, timer, paths: [path] }
      this.waiters.set(path, entry)
    })
    promise.catch(() => {}) // quien espera lo recibe igualmente; esto evita un aviso si se cierra antes de que nadie lo espere
    return {
      promise,
      alias: (p) => { if (p.startsWith(`${PATH}/request/`) && p.length < 200) { entry.paths.push(p); this.waiters.set(p, entry) } },
      cancel: () => { clearTimeout(entry.timer); for (const p of entry.paths) this.waiters.delete(p); promise.catch(() => {}) }
    }
  }

  _signal(m) {
    if (m.type === 0) { // se cayó la conexión con D-Bus
      this.closed = true; this.error = this.error || new PortalError('se perdió la conexión con el escritorio')
      for (const [, e] of this.waiters) { clearTimeout(e.timer); e.reject(this.error) }
      this.waiters.clear()
      return
    }
    if (m.iface === 'org.freedesktop.portal.Request' && m.member === 'Response') {
      const e = this.waiters.get(m.path)
      if (!e) return
      for (const p of e.paths) this.waiters.delete(p)
      clearTimeout(e.timer)
      const [code, results] = m.body
      e.resolve({ code, results: results || {} })
    } else if (m.iface === 'org.freedesktop.portal.Session' && m.member === 'Closed' && m.path === this.session) {
      // El sistema (o la persona, desde su indicador de pantalla compartida) cerró la sesión: se acabó
      this.closed = true
      this.error = new PortalError('el escritorio cerró la sesión de control remoto')
    }
  }

  // ───────────── Entrada ─────────────
  _ok() {
    if (this.closed || !this.session || !this.stream) throw this.error || new PortalError('el control remoto no está disponible')
    if (this.error) throw this.error
  }

  _notify(member, signature, extra) {
    this._ok()
    this.bus.call({ destination: BUS, path: PATH, iface: RD, member, signature: 'oa{sv}' + signature, body: [this.session, {}, ...extra], timeoutMs: 5000 })
      .catch((e) => { this.error = this.error || e }) // el siguiente movimiento lanza y el anfitrión corta la sesión
  }

  moveTo(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('posición no válida')
    this._ok()
    const cx = Math.min(this.stream.w - 1, Math.max(0, x))
    const cy = Math.min(this.stream.h - 1, Math.max(0, y))
    this._notify('NotifyPointerMotionAbsolute', 'udd', [this.stream.id, cx, cy])
  }

  button(b, down) {
    if (!Number.isInteger(b) || b < 0 || b > 2) throw new Error('botón no válido')
    this._notify('NotifyPointerButton', 'iu', [BTN[b], down ? 1 : 0])
  }

  wheel(dx, dy) {
    const n = (v) => Math.max(-MAX_NOTCHES, Math.min(MAX_NOTCHES, Math.trunc(v)))
    // eje 0 = vertical (positivo = hacia abajo), eje 1 = horizontal (positivo = hacia la derecha)
    if (dy) this._notify('NotifyPointerAxisDiscrete', 'ui', [0, n(dy)])
    if (dx) this._notify('NotifyPointerAxisDiscrete', 'ui', [1, n(dx)])
  }

  /** @param {{evdev:number}} k el portal usa los códigos de Linux (evdev), igual que la tabla de teclas */
  key(k, down) {
    if (!k || !Number.isInteger(k.evdev) || k.evdev < 1 || k.evdev > 255) throw new Error('tecla no válida')
    this._notify('NotifyKeyboardKeycode', 'iu', [k.evdev, down ? 1 : 0])
  }

  close() {
    const bus = this.bus; const session = this.session
    this.closed = true
    this.bus = null; this.session = null
    for (const [, e] of this.waiters) { clearTimeout(e.timer); e.reject(new PortalError('cerrado')) }
    this.waiters.clear()
    if (!bus) return
    // Se cierra la sesión del portal (así desaparece el indicador del sistema) y después la conexión, cuando ya salió el mensaje
    if (session) {
      bus.call({ destination: BUS, path: session, iface: 'org.freedesktop.portal.Session', member: 'Close', timeoutMs: 1500 }).catch(() => {}).finally(() => bus.close())
    } else bus.close()
    setTimeout(() => bus.close(), 2000).unref?.()
  }
}

module.exports = { PortalInjector, PortalError, probe, available, isWayland }
