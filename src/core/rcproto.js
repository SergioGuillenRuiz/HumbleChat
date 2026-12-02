'use strict'
// Control remoto de pantalla: el protocolo, PURO (sin Electron ni red), para poder probarlo a fondo.
//
// Quién habla con quién: quien COMPARTE su pantalla entera (el «anfitrión») y quien la VE y pide manejarla (el «controlador»).
// Todo viaja por la conexión directa y autenticada entre los dos (`{t:'rc', d}` del nodo): el anfitrión sabe quién es el controlador
// por la clave de la conexión, NUNCA por lo que diga el mensaje. Aquí solo se define qué mensajes son válidos y qué teclas se admiten.
//
// Regla de oro: todo lo que no encaja EXACTAMENTE con el esquema se descarta (claves de más, tipos raros, números fuera de rango,
// teclas fuera de la lista). Un controlador legítimo nunca manda algo inválido.
const crypto = require('crypto')

const MAX_BYTES = 2048 // un mensaje de control cabe de sobra: más grande = no es de los nuestros
const MAX_EVS = 16 // eventos por mensaje (el controlador agrupa los movimientos)
const MAX_CLIP_CHARS = 8000 // texto del portapapeles que se puede pasar de golpe
const MAX_CLIP_BYTES = 49152 // el peor caso de 8000 caracteres escritos como \uXXXX, con margen
const SID_RE = /^[0-9a-f]{32}$/
const RID_RE = /^[0-9a-f]{16}$/

/** Plazos y topes. Los de seguridad son fijos; las pruebas pueden acortar los plazos (`limits` del anfitrión). */
const LIMITS = Object.freeze({
  ASK_MS: 30000, // tiempo para contestar al diálogo; si no, se rechaza
  DEAD_MS: 4000, // sin NADA válido del controlador durante este tiempo, se corta (interruptor de hombre muerto)
  HB_MS: 1000, // latido en ambos sentidos
  START_MS: 10000, // tope para que el aviso, el atajo y el inyector queden listos
  CLIENT_ASK_MS: 75000, // lo que espera el controlador la respuesta: el diálogo de la persona (30 s) y, en Wayland, además el del sistema (otros 30 s)
  CLIENT_DEAD_MS: 6000, // el controlador da por perdido al anfitrión si calla tanto
  MAX_MS: 30 * 60 * 1000, // cada permiso dura como mucho 30 min: para seguir hay que volver a pedirlo y volver a aceptar
  HOLD_MS: 20000, // una tecla o botón no puede quedar pulsado más tiempo del que dura un arrastre razonable
  REQ_PER_MIN: 3, // peticiones por persona y minuto
  BLOCK_AFTER: 3, // rechazos seguidos de una persona tras los que se la deja de atender un rato
  BLOCK_MS: 5 * 60 * 1000,
  GLOBAL_PER_10MIN: 8, // diálogos en total, pidan quienes pidan
  EV_RATE: 240, // eventos por segundo que se aplican (el resto se descarta)
  EV_BURST: 240,
  ABUSE_DROPS: 2000, // eventos descartados por ritmo antes de cortar la sesión
  ABUSE_BAD: 20, // mensajes inválidos del controlador antes de cortar
  MAX_DOWN_KEYS: 8, // teclas pulsadas a la vez (los botones son solo tres)
  CLIP_MIN_MS: 1500, // entre dos operaciones de portapapeles (enviar o traer) de una misma sesión
  CLIP_MAX_OPS: 40, // operaciones de portapapeles por sesión
  CLIP_PULL_MS: 5000 // plazo para que llegue el portapapeles que se pidió (si llega fuera de plazo, se descarta)
})

/** Motivos que se pueden dar al controlador cuando no se concede. */
const NO_WHY = new Set(['denied', 'unsupported', 'busy', 'notsharing', 'nocall', 'rate', 'error', 'timeout', 'blocked'])
/** Avisos del anfitrión al controlador sin cortar la sesión: Windows no deja manejar la ventana de delante / ya se puede otra vez. */
const NOTE_CODES = new Set(['blocked', 'clear'])
/** Motivos de fin de una sesión. */
const END_WHY = new Set(['stop', 'host', 'lost', 'max', 'abuse', 'share', 'call', 'error', 'banner', 'quit'])

// ───────────── Teclas ─────────────
// Solo se admite la posición física de la tecla (`KeyboardEvent.code`) y SOLO las de esta lista: jamás un número que llegue de fuera.
// evdev = código de Linux (el de X11 es evdev + 8); sc = código de exploración de Windows (conjunto 1); ext = lleva el prefijo E0.
// Fuera a propósito: Meta/Windows, PrintScreen, Pausa, BloqMayús, BloqNum, teclas multimedia, de energía y de menú.
const KEY_LIST = [
  ['Escape', 1, 1], ['Digit1', 2, 2], ['Digit2', 3, 3], ['Digit3', 4, 4], ['Digit4', 5, 5], ['Digit5', 6, 6], ['Digit6', 7, 7],
  ['Digit7', 8, 8], ['Digit8', 9, 9], ['Digit9', 10, 10], ['Digit0', 11, 11], ['Minus', 12, 12], ['Equal', 13, 13],
  ['Backspace', 14, 14], ['Tab', 15, 15],
  ['KeyQ', 16, 16], ['KeyW', 17, 17], ['KeyE', 18, 18], ['KeyR', 19, 19], ['KeyT', 20, 20], ['KeyY', 21, 21], ['KeyU', 22, 22],
  ['KeyI', 23, 23], ['KeyO', 24, 24], ['KeyP', 25, 25], ['BracketLeft', 26, 26], ['BracketRight', 27, 27], ['Enter', 28, 28],
  ['ControlLeft', 29, 29],
  ['KeyA', 30, 30], ['KeyS', 31, 31], ['KeyD', 32, 32], ['KeyF', 33, 33], ['KeyG', 34, 34], ['KeyH', 35, 35], ['KeyJ', 36, 36],
  ['KeyK', 37, 37], ['KeyL', 38, 38], ['Semicolon', 39, 39], ['Quote', 40, 40], ['Backquote', 41, 41], ['ShiftLeft', 42, 42],
  ['Backslash', 43, 43],
  ['KeyZ', 44, 44], ['KeyX', 45, 45], ['KeyC', 46, 46], ['KeyV', 47, 47], ['KeyB', 48, 48], ['KeyN', 49, 49], ['KeyM', 50, 50],
  ['Comma', 51, 51], ['Period', 52, 52], ['Slash', 53, 53], ['ShiftRight', 54, 54], ['NumpadMultiply', 55, 55], ['AltLeft', 56, 56],
  ['Space', 57, 57],
  ['F1', 59, 59], ['F2', 60, 60], ['F3', 61, 61], ['F4', 62, 62], ['F5', 63, 63], ['F6', 64, 64], ['F7', 65, 65], ['F8', 66, 66],
  ['F9', 67, 67], ['F10', 68, 68],
  ['Numpad7', 71, 71], ['Numpad8', 72, 72], ['Numpad9', 73, 73], ['NumpadSubtract', 74, 74], ['Numpad4', 75, 75],
  ['Numpad5', 76, 76], ['Numpad6', 77, 77], ['NumpadAdd', 78, 78], ['Numpad1', 79, 79], ['Numpad2', 80, 80], ['Numpad3', 81, 81],
  ['Numpad0', 82, 82], ['NumpadDecimal', 83, 83],
  ['IntlBackslash', 86, 86], ['F11', 87, 87], ['F12', 88, 88],
  ['NumpadEnter', 96, 28, 1], ['ControlRight', 97, 29, 1], ['NumpadDivide', 98, 53, 1], ['AltRight', 100, 56, 1],
  ['Home', 102, 71, 1], ['ArrowUp', 103, 72, 1], ['PageUp', 104, 73, 1], ['ArrowLeft', 105, 75, 1], ['ArrowRight', 106, 77, 1],
  ['End', 107, 79, 1], ['ArrowDown', 108, 80, 1], ['PageDown', 109, 81, 1], ['Insert', 110, 82, 1], ['Delete', 111, 83, 1]
]
/** code → { evdev, sc, ext }. Sin prototipo y congelada: `KEYS['__proto__']` o `KEYS.constructor` no existen. */
const KEYS = (() => {
  const t = Object.create(null)
  for (const [code, evdev, sc, ext = 0] of KEY_LIST) t[code] = Object.freeze({ evdev, sc, ext })
  return Object.freeze(t)
})()
const isKey = (c) => typeof c === 'string' && c.length <= 20 && Object.hasOwn(KEYS, c)

const MODIFIERS = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight'])
const CTRL = new Set(['ControlLeft', 'ControlRight'])
const ALT = new Set(['AltLeft', 'AltRight'])
const SYS_FKEYS = new Set(['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'Backspace', 'Delete'])
/**
 * Combinaciones que no se inyectan jamás: Ctrl+Alt+F1…F12 (cambio de consola), Ctrl+Alt+Retroceso (cierra X en algunas
 * configuraciones) y Ctrl+Alt+Supr. No son una barrera de seguridad (con el ratón se puede hacer casi todo) sino quitar de en medio
 * las que cortan la sesión gráfica del anfitrión sin que él pueda deshacerlo.
 * @param {string} code tecla que se va a pulsar
 * @param {Iterable<string>} down teclas ya pulsadas
 */
function forbiddenChord(code, down) {
  if (!SYS_FKEYS.has(code)) return false
  let c = false; let a = false
  for (const k of down) { if (CTRL.has(k)) c = true; if (ALT.has(k)) a = true }
  return c && a
}

// ───────────── Validación ─────────────
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
/** El objeto tiene EXACTAMENTE estas claves (propias). */
const only = (o, ...keys) => { const own = Object.keys(o); return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k)) }
const unit = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1
const int = (n, lo, hi) => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi

/** Un evento de entrada: lo que se entrega ya limpio y copiado, o null si no es válido. */
function cleanEvent(e) {
  if (!isObj(e) || typeof e.e !== 'string') return null
  switch (e.e) {
    case 'm': return only(e, 'e', 'x', 'y') && unit(e.x) && unit(e.y) ? { e: 'm', x: e.x, y: e.y } : null
    case 'd': case 'u': return only(e, 'e', 'b', 'x', 'y') && int(e.b, 0, 2) && unit(e.x) && unit(e.y) ? { e: e.e, b: e.b, x: e.x, y: e.y } : null
    case 'w': return only(e, 'e', 'dx', 'dy') && int(e.dx, -10, 10) && int(e.dy, -10, 10) && (e.dx !== 0 || e.dy !== 0) ? { e: 'w', dx: e.dx, dy: e.dy } : null
    case 'k': return only(e, 'e', 'c', 'd') && isKey(e.c) && (e.d === 0 || e.d === 1) ? { e: 'k', c: e.c, d: e.d } : null
    default: return null
  }
}

/** Texto de portapapeles válido: cadena bien formada, no vacía y de hasta MAX_CLIP_CHARS caracteres. */
const isClipText = (t) => typeof t === 'string' && t.length >= 1 && t.length <= MAX_CLIP_CHARS && (typeof t.isWellFormed !== 'function' || t.isWellFormed())

/** Un mensaje de control completo → copia limpia `{k, …}` o null. Nunca lanza. */
function cleanMsg(d) {
  try {
    if (!isObj(d) || typeof d.k !== 'string') return null
    if (JSON.stringify(d).length > (d.k === 'cs' || d.k === 'cr' ? MAX_CLIP_BYTES : MAX_BYTES)) return null
    switch (d.k) {
      case 'req': return only(d, 'k', 'rid') && RID_RE.test(d.rid) ? { k: 'req', rid: d.rid } : null
      case 'ok':
        if (only(d, 'k', 'rid', 'sid', 'clip')) return d.clip === true && RID_RE.test(d.rid) && SID_RE.test(d.sid) ? { k: 'ok', rid: d.rid, sid: d.sid, clip: true } : null
        return only(d, 'k', 'rid', 'sid') && RID_RE.test(d.rid) && SID_RE.test(d.sid) ? { k: 'ok', rid: d.rid, sid: d.sid } : null
      case 'no': return only(d, 'k', 'rid', 'why') && RID_RE.test(d.rid) && NO_WHY.has(d.why) ? { k: 'no', rid: d.rid, why: d.why } : null
      case 'hb': return only(d, 'k', 'sid') && SID_RE.test(d.sid) ? { k: 'hb', sid: d.sid } : null
      case 'end': return only(d, 'k', 'sid', 'why') && SID_RE.test(d.sid) && END_WHY.has(d.why) ? { k: 'end', sid: d.sid, why: d.why } : null
      case 'note': return only(d, 'k', 'sid', 'code') && SID_RE.test(d.sid) && NOTE_CODES.has(d.code) ? { k: 'note', sid: d.sid, code: d.code } : null
      // Portapapeles (solo si el anfitrión lo permitió en el diálogo de ESA sesión): cs = «pon esto en tu portapapeles», cg = «dame el tuyo», cr = respuesta
      case 'cs': return only(d, 'k', 'sid', 'text') && SID_RE.test(d.sid) && isClipText(d.text) ? { k: 'cs', sid: d.sid, text: d.text } : null
      case 'cr': return only(d, 'k', 'sid', 'text') && SID_RE.test(d.sid) && isClipText(d.text) ? { k: 'cr', sid: d.sid, text: d.text } : null
      case 'cg': return only(d, 'k', 'sid') && SID_RE.test(d.sid) ? { k: 'cg', sid: d.sid } : null
      case 'in': {
        if (!only(d, 'k', 'sid', 'seq', 'evs') || !SID_RE.test(d.sid) || !int(d.seq, 0, 2 ** 31) || !Array.isArray(d.evs) || d.evs.length < 1 || d.evs.length > MAX_EVS) return null
        const evs = []
        for (const e of d.evs) { const c = cleanEvent(e); if (!c) return null; evs.push(c) } // un evento malo invalida todo el mensaje
        return { k: 'in', sid: d.sid, seq: d.seq, evs }
      }
      default: return null
    }
  } catch { return null }
}

// ───────────── Utilidades ─────────────
const newSid = () => crypto.randomBytes(16).toString('hex')
const newRid = () => crypto.randomBytes(8).toString('hex')

/** Comparación del identificador de sesión en tiempo constante. */
function sidEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/** Cubo de fichas: `take(n, now)` es true si hay fichas; se rellena a `rate` por segundo hasta `burst`. */
class Bucket {
  constructor(rate, burst, now) { this.rate = rate; this.burst = burst; this.tokens = burst; this.at = now }
  take(n, now) {
    const dt = Math.max(0, now - this.at)
    this.at = now
    this.tokens = Math.min(this.burst, this.tokens + (dt / 1000) * this.rate)
    if (this.tokens < n) return false
    this.tokens -= n
    return true
  }
}

/**
 * Texto de una persona para enseñarlo en el diálogo del sistema: sin controles ni marcas de dirección (una «‮» invertiría lo que se
 * lee), sin saltos de línea y corto. El nombre lo escribe el otro: aquí no se fía.
 */
function safeLabel(s, max = 32) {
  const t = String(s ?? '').normalize('NFKC').replace(/[\p{C}\p{Zl}\p{Zp}؜‎‏‪-‮⁦-⁩]/gu, ' ').replace(/\s+/g, ' ').trim()
  return (t.length > max ? t.slice(0, max - 1) + '…' : t) || 'Alguien'
}

module.exports = {
  MAX_BYTES, MAX_EVS, MAX_CLIP_CHARS, MAX_CLIP_BYTES, LIMITS, NO_WHY, END_WHY, NOTE_CODES, KEYS, KEY_LIST, MODIFIERS, isKey, forbiddenChord,
  cleanEvent, cleanMsg, newSid, newRid, sidEquals, Bucket, safeLabel, SID_RE, RID_RE
}
