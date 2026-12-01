'use strict'
// Inyección de ratón y teclado en X11 (extensión XTEST) con el paquete puro-JS `x11`: sin binarios nativos ni programas externos.
// Solo X11 de verdad: en Wayland (aunque haya XWayland) NO se usa, porque movería solo las ventanas X y daría una falsa sensación de
// control (ver `available()`).
//
// Contrato común de los inyectores (lo usa remotecontrol.js):
//   init() → Promise (lanza si no se puede)   moveTo(x, y) píxeles de la pantalla (raíz)   button(b, down) b: 0 izq., 1 centro, 2 der.
//   wheel(dx, dy) pasos de rueda (dy > 0 = hacia abajo)   key({evdev}, down)   close()
// Cualquier fallo LANZA: el anfitrión corta la sesión y suelta todo.
const BUTTON = [1, 2, 3] // izquierdo, central, derecho → botones de X11
const WHEEL_UP = 4; const WHEEL_DOWN = 5; const WHEEL_LEFT = 6; const WHEEL_RIGHT = 7
const MAX_NOTCHES = 10

/** ¿Hay un servidor X11 «de verdad» al que hablar? (no Wayland, aunque exista XWayland). */
function available(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return { ok: false, reason: 'no es Linux' }
  if (env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY) return { ok: false, reason: 'Wayland: el sistema no permite que una aplicación maneje el ratón y el teclado de todo el escritorio' }
  if (!env.DISPLAY) return { ok: false, reason: 'no hay pantalla X11' }
  // Solo una pantalla LOCAL (socket de Unix, «:0»): nunca un servidor X de otra máquina por red
  if (!/^:\d{1,3}(\.\d{1,2})?$/.test(env.DISPLAY)) return { ok: false, reason: 'la pantalla X11 no es local' }
  return { ok: true }
}

class X11Injector {
  /** @param {{env?:object}} [o] `env` solo para pruebas (otro DISPLAY) */
  constructor(o = {}) {
    this.env = o.env || process.env
    this.display = null
    this.test = null
    this.root = 0
    this.w = 0
    this.h = 0
    this.closed = false
    this.error = null
    this.autorepeat = true // el servidor X repite solo una tecla mantenida
  }

  /** Conecta y comprueba que existe XTEST. Lanza si algo falta. */
  init() {
    const a = available(this.env)
    if (!a.ok) return Promise.reject(new Error(a.reason))
    const x11 = require('x11')
    return new Promise((resolve, reject) => {
      let done = false
      const fail = (e) => { if (done) { this.error = this.error || e; return } done = true; this.closed = true; reject(e instanceof Error && e.message ? e : new Error('no se pudo conectar con la pantalla X11 ' + this.env.DISPLAY + (e && (e.code || e.message) ? ' (' + (e.code || e.message) + ')' : ''))) }
      let timer = setTimeout(() => fail(new Error('X11 no responde')), 5000)
      const clear = () => { clearTimeout(timer); timer = null }
      try {
        x11.createClient({ display: this.env.DISPLAY }, (err, display) => {
          if (err || !display) { clear(); return fail(err || new Error('sin respuesta de X11')) }
          this.display = display
          const X = display.client
          X.on('error', (e) => { this.error = this.error || e })
          X.on('end', () => { this.closed = true })
          const scr = display.screen[0]
          this.root = scr.root
          this.w = scr.pixel_width
          this.h = scr.pixel_height
          if (!(this.w > 0 && this.h > 0)) { clear(); return fail(new Error('tamaño de pantalla desconocido')) }
          X.require('xtest', (e2, test) => {
            clear()
            if (e2 || !test) return fail(e2 || new Error('XTEST no disponible'))
            if (this.closed) return fail(new Error('X11 se cerró'))
            this.test = test
            done = true
            resolve()
          })
        })
      } catch (e) { clear(); fail(e) }
    })
  }

  _fake(type, detail, x = 0, y = 0) {
    if (this.closed || !this.test) throw new Error('X11 no está disponible')
    if (this.error) throw this.error
    this.test.FakeInput(type, detail, 0, this.root, x, y)
  }

  /** Posición actual del puntero en píxeles de la pantalla (para comprobar que la geometría coincide con la de Electron). */
  cursor() {
    if (this.closed || !this.test) return Promise.reject(new Error('X11 no está disponible'))
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('X11 no responde')), 3000)
      this.display.client.QueryPointer(this.root, (err, p) => { clearTimeout(t); return err || !p ? reject(err || new Error('sin respuesta')) : resolve({ x: p.rootX, y: p.rootY }) })
    })
  }

  moveTo(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('posición no válida')
    const cx = Math.min(this.w - 1, Math.max(0, Math.round(x)))
    const cy = Math.min(this.h - 1, Math.max(0, Math.round(y)))
    this._fake(this.test?.MotionNotify ?? 6, 0, cx, cy) // detalle 0 = posición absoluta
  }

  button(b, down) {
    if (!Number.isInteger(b) || b < 0 || b > 2) throw new Error('botón no válido')
    this._fake(down ? this.test.ButtonPress : this.test.ButtonRelease, BUTTON[b])
  }

  wheel(dx, dy) {
    const n = (v) => Math.min(MAX_NOTCHES, Math.abs(Math.trunc(v)))
    const click = (btn) => { this._fake(this.test.ButtonPress, btn); this._fake(this.test.ButtonRelease, btn) }
    if (dy) for (let i = 0, k = n(dy); i < k; i++) click(dy > 0 ? WHEEL_DOWN : WHEEL_UP)
    if (dx) for (let i = 0, k = n(dx); i < k; i++) click(dx > 0 ? WHEEL_RIGHT : WHEEL_LEFT)
  }

  /** @param {{evdev:number}} k código de Linux de la tecla; el de X11 es evdev + 8 */
  key(k, down) {
    if (!k || !Number.isInteger(k.evdev) || k.evdev < 1 || k.evdev > 255 - 8) throw new Error('tecla no válida')
    this._fake(down ? this.test.KeyPress : this.test.KeyRelease, k.evdev + 8)
  }

  close() {
    if (this.closed && !this.display) return
    this.closed = true
    const d = this.display
    this.display = null
    this.test = null
    try { d?.client.terminate() } catch {}
  }
}

module.exports = { X11Injector, available }
