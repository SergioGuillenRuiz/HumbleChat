'use strict'
// Inyección de ratón y teclado en Windows con SendInput (user32.dll) a través de `koffi` (llamadas nativas sin compilar nada).
// Las estructuras INPUT se montan a mano en un Buffer con el formato exacto de Windows de 64 bits (40 bytes), y así el formato se
// puede comprobar en cualquier sistema (test/rc.win.test.js). Todo falla CERRADO: sin koffi, sin user32, en otra arquitectura o si
// Windows rechaza la entrada, se lanza un error y el anfitrión corta la sesión.
//
// Teclas: se envía el CÓDIGO DE EXPLORACIÓN (posición física, igual que `KeyboardEvent.code`), nunca un carácter.
// Límites del sistema: no llega a ventanas ejecutadas como administrador ni a la pantalla de UAC (aislamiento UIPI). Windows descarta
// esa entrada SIN avisar (SendInput no da error), así que `blocked()` mira la ventana de delante para que el anfitrión pueda decírselo
// con claridad a las dos personas en vez de dejar al controlador sin saber por qué «no pasa nada».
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

const apiCache2 = new WeakMap()
/** Funciones para saber si la ventana de delante es de administrador (se cargan la primera vez que hacen falta). */
function loadPrivApi(koffi) {
  let f = apiCache2.get(koffi)
  if (f) return f
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  f = {
    GetForegroundWindow: user32.func('void *GetForegroundWindow()'),
    GetWindowThreadProcessId: user32.func('uint32 GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)'),
    OpenProcess: kernel32.func('void *OpenProcess(uint32 access, int inherit, uint32 pid)'),
    CloseHandle: kernel32.func('int CloseHandle(void *h)'),
    GetCurrentProcess: kernel32.func('void *GetCurrentProcess()'),
    OpenProcessToken: advapi32.func('int OpenProcessToken(void *proc, uint32 access, _Out_ void **token)'),
    GetTokenInformation: advapi32.func('int GetTokenInformation(void *token, int cls, _Out_ uint32 *info, uint32 len, _Out_ uint32 *ret)')
  }
  apiCache2.set(koffi, f)
  return f
}
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TOKEN_QUERY = 0x0008
const TOKEN_ELEVATION = 20

/** ¿El proceso `proc` (un manejador) se ejecuta con privilegios elevados? null si no se pudo saber, 'denied' si ni siquiera deja mirarlo. */
function tokenElevated(f, proc) {
  const tok = [null]
  if (!f.OpenProcessToken(proc, TOKEN_QUERY, tok) || !tok[0]) return 'denied'
  try {
    const info = [0]; const ret = [0]
    if (!f.GetTokenInformation(tok[0], TOKEN_ELEVATION, info, 4, ret)) return null
    return info[0] !== 0
  } finally { try { f.CloseHandle(tok[0]) } catch {} }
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

  /**
   * ¿Windows va a descartar la entrada que mandemos ahora? Devuelve 'elevated' (la ventana de delante es de administrador),
   * 'secure' (no hay ventana de delante: la pantalla de permisos UAC o el bloqueo de sesión) o null (se puede manejar o no se sabe).
   * Nunca lanza. Si este programa ya va como administrador, solo cuenta el escritorio seguro.
   */
  blocked() {
    if (this.closed || !this.api) return null
    try {
      const f = (this.priv ||= loadPrivApi(this.koffiMod || require('koffi')))
      const hwnd = f.GetForegroundWindow()
      if (!hwnd) { this.noFront = (this.noFront || 0) + 1; return this.noFront >= 2 ? 'secure' : null } // un instante sin ventana es normal al cambiar
      this.noFront = 0
      if (this.selfElevated === undefined) { const me = tokenElevated(f, f.GetCurrentProcess()); this.selfElevated = me === true }
      if (this.selfElevated) return null
      const pid = [0]
      f.GetWindowThreadProcessId(hwnd, pid)
      if (!pid[0]) return null
      const h = f.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid[0])
      if (!h) return 'elevated' // ni siquiera deja mirarlo: es de otro nivel (administrador o del sistema)
      try {
        const e = tokenElevated(f, h)
        return e === true || e === 'denied' ? 'elevated' : null
      } finally { try { f.CloseHandle(h) } catch {} }
    } catch { return null }
  }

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
