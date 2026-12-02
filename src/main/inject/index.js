'use strict'
// Elige el inyector de ratón y teclado según el sistema y envuelve su ciclo de vida: cada sesión de control remoto crea uno nuevo
// (init al empezar, close al acabar) y nunca queda ninguna conexión abierta con el sistema fuera de una sesión.
const x11 = require('./x11')
const win32 = require('./win32')
const portal = require('./portal')

/**
 * Solo para pruebas (HUMBLECHAT_RC_TEST=record): en vez de tocar el sistema, apunta lo que se le pide. Quita capacidades, nunca las
 * añade: con él no se mueve el ratón de nadie.
 */
class RecordInjector {
  constructor(sink) { this.sink = sink; this.virtual = true; this.autorepeat = true; this.open = false }
  async init() { this.open = true; this.sink.push(['init']) }
  async cursor() { return null }
  _r(...a) { if (!this.open) throw new Error('inyector cerrado'); this.sink.push(a) }
  moveTo(x, y) { this._r('move', x, y) }
  button(b, d) { this._r('btn', b, d) }
  wheel(dx, dy) { this._r('wheel', dx, dy) }
  key(k, d) { this._r('key', k.evdev, d) }
  close() { if (this.open) this.sink.push(['close']); this.open = false }
}

/** ¿Hay un inyector utilizable en este sistema? (sin efectos: conecta, comprueba y cierra) */
async function probe(env = process.env, sink = null) {
  if (env.HUMBLECHAT_RC_TEST === 'record') return { ok: true }
  if (process.platform === 'linux' && portal.isWayland(env)) return portal.probe(env) // Wayland: portal del escritorio (sin abrir sesión ni diálogos)
  const a = process.platform === 'win32' ? win32.available() : x11.available(env)
  if (!a.ok) return a
  const inj = create(env, sink)
  try { await inj.init(); return { ok: true } } catch (e) { return { ok: false, reason: String(e?.message || e) } } finally { try { inj.close() } catch {} }
}

/** Un inyector nuevo para el sistema actual. */
function create(env = process.env, sink = null) {
  if (env.HUMBLECHAT_RC_TEST === 'record') return new RecordInjector(sink || [])
  if (process.platform === 'win32') return new win32.Win32Injector()
  if (process.platform === 'linux') return portal.isWayland(env) ? new portal.PortalInjector({ env }) : new x11.X11Injector({ env })
  throw new Error('este sistema no admite el control remoto')
}

/** Lo que usa RcHost: un solo objeto que por dentro renueva el inyector real en cada sesión. */
class SessionInjector {
  constructor(env = process.env, sink = null) { this.env = env; this.sink = sink; this.impl = null; this.wayland = process.platform === 'linux' && env.HUMBLECHAT_RC_TEST !== 'record' && portal.isWayland(env) }
  get autorepeat() { return this.impl ? this.impl.autorepeat : true }
  get virtual() { return !!this.impl?.virtual }
  /** ¿Algún paso de `init` espera a una persona? (el diálogo del portal en Wayland: se le da tiempo) */
  get interactive() { return this.wayland }
  /** `'stream'`: las coordenadas son las del monitor cedido por el portal; si no, las de la pantalla del sistema. */
  get coordSpace() { return this.impl ? this.impl.coordSpace || 'screen' : this.wayland ? 'stream' : 'screen' }
  geometry() { return this.impl?.geometry?.() ?? null }
  /** Solo Windows lo sabe: ¿el sistema va a descartar la entrada (ventana de administrador, pantalla de UAC)? */
  blocked() { return this.impl?.blocked?.() ?? null }
  async init() {
    this.close()
    const impl = create(this.env, this.sink)
    this.impl = impl
    try { await impl.init() } catch (e) { try { impl.close() } catch {} ; if (this.impl === impl) this.impl = null; throw e }
  }
  _i() { if (!this.impl) throw new Error('inyector cerrado'); return this.impl }
  cursor() { return this._i().cursor() }
  moveTo(x, y) { return this._i().moveTo(x, y) }
  button(b, d) { return this._i().button(b, d) }
  wheel(dx, dy) { return this._i().wheel(dx, dy) }
  key(k, d) { return this._i().key(k, d) }
  close() { const i = this.impl; this.impl = null; if (i) try { i.close() } catch {} }
}

module.exports = { probe, create, SessionInjector, RecordInjector }
