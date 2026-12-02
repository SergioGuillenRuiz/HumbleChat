'use strict'
// Inyección de ratón y teclado en Windows con SendInput (user32.dll) a través de `koffi` (llamadas nativas sin compilar nada).
// Las estructuras INPUT se montan a mano en un Buffer con el formato exacto de Windows de 64 bits (40 bytes), y así el formato se
// puede comprobar en cualquier sistema (test/rc.win.test.js). Todo falla CERRADO: sin koffi, sin user32, en otra arquitectura o si
// Windows rechaza la entrada, se lanza un error y el anfitrión corta la sesión.
//
// Teclas: se envía el CÓDIGO DE EXPLORACIÓN (posición física, igual que `KeyboardEvent.code`), nunca un carácter.
// Límites del sistema: no llega a ventanas ejecutadas como administrador ni a la pantalla de UAC (aislamiento UIPI); en ese caso
// Windows rechaza la entrada y la sesión se corta.
const INPUT_MOUSE = 0
const INPUT_KEYBOARD = 1
const INPUT_SIZE = 40
const MOUSE = { move: 0x0001, ldown: 0x0002, lup: 0x0004, rdown: 0x0008, rup: 0x0010, mdown: 0x0020, mup: 0x0040, wheel: 0x0800, hwheel: 0x1000 }
const KEY = { ext: 0x0001, up: 0x0002, scan: 0x0008 }
const WHEEL_DELTA = 120
const MAX_NOTCHES = 10

/** INPUT de ratón (flags de MOUSEEVENTF_*; `data` firmado para la rueda). */
function packMouse(flags, data = 0) {
  const b = Buffer.alloc(INPUT_SIZE)
  b.writeUInt32LE(INPUT_MOUSE, 0)
  // dx@8 dy@12 (sin usar: el movimiento va con SetCursorPos), mouseData@16, dwFlags@20, time@24, dwExtraInfo@32
  b.writeInt32LE(data | 0, 16)
  b.writeUInt32LE(flags >>> 0, 20)
  return b
}

/** INPUT de teclado por código de exploración. */
function packKey(sc, ext, down) {
  if (!Number.isInteger(sc) || sc < 1 || sc > 0xff) throw new Error('tecla no válida')
  const b = Buffer.alloc(INPUT_SIZE)
  b.writeUInt32LE(INPUT_KEYBOARD, 0)
  // wVk@8 (0), wScan@10, dwFlags@12, time@16, dwExtraInfo@24
  b.writeUInt16LE(sc, 10)
  b.writeUInt32LE((KEY.scan | (ext ? KEY.ext : 0) | (down ? 0 : KEY.up)) >>> 0, 12)
  return b
}

/** ¿Se puede usar aquí? (Windows de 64 bits; koffi se carga después, solo si hace falta). */
function available(platform = process.platform, arch = process.arch) {
  if (platform !== 'win32') return { ok: false, reason: 'no es Windows' }
  if (arch !== 'x64') return { ok: false, reason: 'solo Windows de 64 bits' }
  return { ok: true }
}

const apiCache = new WeakMap()
/** Carga user32 UNA vez por módulo koffi (koffi no deja definir dos veces el mismo tipo). */
function loadApi(koffi) {
  let f = apiCache.get(koffi)
  if (f) return f
  const user32 = koffi.load('user32.dll')
  koffi.struct('HC_POINT', { x: 'int32', y: 'int32' })
  f = {
    SendInput: user32.func('uint32 SendInput(uint32 cInputs, void *pInputs, int cbSize)'),
    SetCursorPos: user32.func('int SetCursorPos(int x, int y)'),
    GetCursorPos: user32.func('int GetCursorPos(_Out_ HC_POINT *pt)'),
    GetSystemMetrics: user32.func('int GetSystemMetrics(int index)')
  }
  apiCache.set(koffi, f)
  return f
}

class Win32Injector {
  /** @param {{koffi?:object, platform?:string, arch?:string}} [o] solo para pruebas */
  constructor(o = {}) {
    this.koffiMod = o.koffi || null
    this.platform = o.platform || process.platform
    this.arch = o.arch || process.arch
    this.api = null
    this.closed = false
    this.autorepeat = false // Windows no repite una tecla inyectada: la repite el controlador con sus propios «pulsar»
  }

  async init() {
    const a = available(this.platform, this.arch)
    if (!a.ok) throw new Error(a.reason)
    const koffi = this.koffiMod || require('koffi')
    const f = loadApi(koffi)
    const api = {
      send: (buf) => { if (f.SendInput(1, buf, INPUT_SIZE) !== 1) throw new Error('Windows rechazó la entrada') },
      setPos: (x, y) => { if (!f.SetCursorPos(x, y)) throw new Error('Windows no dejó mover el puntero') },
      getPos: () => { const pt = {}; if (!f.GetCursorPos(pt)) throw new Error('no se pudo leer el puntero'); return { x: pt.x | 0, y: pt.y | 0 } },
      metrics: (i) => f.GetSystemMetrics(i)
    }
    // Autoprueba SIN mover nada visible: leer el puntero y volver a ponerlo donde está
    const p = api.getPos()
    api.setPos(p.x, p.y)
    const q = api.getPos()
    if (q.x !== p.x || q.y !== p.y) throw new Error('el puntero no se quedó donde se puso')
    const vx = api.metrics(76); const vy = api.metrics(77) // origen del escritorio virtual (puede ser negativo)
    const vw = api.metrics(78); const vh = api.metrics(79)
    if (!(vw > 0 && vh > 0)) throw new Error('tamaño del escritorio desconocido')
    this.api = api
    this.vs = { x: vx, y: vy, w: vw, h: vh }
  }

  _ok() { if (this.closed || !this.api) throw new Error('Windows no está disponible') }

  /** Posición actual del puntero (píxeles físicos). */
  async cursor() { this._ok(); return this.api.getPos() }

  moveTo(x, y) {
    this._ok()
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('posición no válida')
    const { x: vx, y: vy, w, h } = this.vs
    const cx = Math.min(vx + w - 1, Math.max(vx, Math.round(x)))
    const cy = Math.min(vy + h - 1, Math.max(vy, Math.round(y)))
    this.api.setPos(cx, cy)
  }

  button(b, down) {
    this._ok()
    const f = [[MOUSE.ldown, MOUSE.lup], [MOUSE.mdown, MOUSE.mup], [MOUSE.rdown, MOUSE.rup]][b]
    if (!Number.isInteger(b) || !f) throw new Error('botón no válido')
    this.api.send(packMouse(down ? f[0] : f[1]))
  }

  wheel(dx, dy) {
    this._ok()
    const n = (v) => Math.max(-MAX_NOTCHES, Math.min(MAX_NOTCHES, Math.trunc(v)))
    // En Windows un valor positivo en vertical es «hacia arriba» (alejándose de quien mira): el nuestro, positivo = hacia abajo
    if (dy) this.api.send(packMouse(MOUSE.wheel, -n(dy) * WHEEL_DELTA))
    if (dx) this.api.send(packMouse(MOUSE.hwheel, n(dx) * WHEEL_DELTA))
  }

  key(k, down) {
    this._ok()
    if (!k) throw new Error('tecla no válida')
    this.api.send(packKey(k.sc, k.ext, down))
  }

  close() { this.closed = true; this.api = null }
}

module.exports = { Win32Injector, available, packMouse, packKey, INPUT_SIZE, MOUSE, KEY }
