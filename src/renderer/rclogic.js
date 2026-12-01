// Control remoto de pantalla — la parte PURA del controlador (sin DOM): dónde cae el puntero sobre el vídeo de la pantalla ajena, cómo
// se convierten la rueda y las teclas al protocolo (src/core/rcproto.js) y cómo se agrupan los movimientos antes de enviarlos.

/**
 * Zona del elemento <video> que ocupa realmente la imagen (el vídeo se ajusta con barras si las proporciones no coinciden).
 * @returns {{x:number,y:number,w:number,h:number}|null} en píxeles relativos a la caja del vídeo
 */
export function contentRect(boxW, boxH, vidW, vidH) {
  if (!(boxW > 0 && boxH > 0 && vidW > 0 && vidH > 0)) return null
  const k = Math.min(boxW / vidW, boxH / vidH)
  const w = vidW * k; const h = vidH * k
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h }
}

/**
 * Posición del puntero (relativa a la caja) → coordenadas 0..1 de la pantalla remota. Fuera de la imagen (en las barras) devuelve null:
 * nada se manda; con `clamp` (para soltar un botón arrastrado fuera) se recorta al borde.
 */
export function toUnit(px, py, rect, clamp = false) {
  if (!rect || !Number.isFinite(px) || !Number.isFinite(py)) return null
  let x = (px - rect.x) / rect.w
  let y = (py - rect.y) / rect.h
  const eps = 1e-6 // el borde exacto no debe caer fuera por un error de redondeo
  if (!clamp && (x < -eps || x > 1 + eps || y < -eps || y > 1 + eps)) return null
  x = Math.min(1, Math.max(0, x)); y = Math.min(1, Math.max(0, y))
  return { x, y }
}

/** Rueda del navegador → pasos enteros de -10 a 10 (un paso ≈ una muesca: 100 px, 3 líneas o una página). */
export function wheelSteps(delta, mode = 0) {
  if (!Number.isFinite(delta) || delta === 0) return 0
  const unit = mode === 1 ? 3 : mode === 2 ? 10 : 100 // 0 = píxeles, 1 = líneas, 2 = páginas
  const n = Math.max(1, Math.round(Math.abs(delta) / unit))
  return Math.sign(delta) * Math.min(10, n)
}

/** Botón del ratón del navegador → 0 izquierdo, 1 central, 2 derecho; los demás (atrás, adelante…) no se mandan. */
export const mouseButton = (b) => (b === 0 || b === 1 || b === 2 ? b : null)

/** ¿Es el atajo para soltar el control? (Ctrl+Alt+Mayús+Esc, el mismo que usa el anfitrión) */
export const isExitChord = (e) => e.code === 'Escape' && !!e.ctrlKey && !!e.altKey && !!e.shiftKey

/**
 * Cola de eventos: los movimientos seguidos se funden en el último (basta la posición final) y el resto conserva su orden.
 * `drain()` devuelve como mucho `max` eventos.
 */
export class EventQueue {
  constructor(max = 64) { this.max = max; this.list = []; this.pendingMove = null }
  move(x, y) { this.pendingMove = { e: 'm', x, y } }
  push(ev) { this._flushMove(); this.list.push(ev); if (this.list.length > this.max * 4) this.list.splice(0, this.list.length - this.max * 4) }
  _flushMove() { if (this.pendingMove) { this.list.push(this.pendingMove); this.pendingMove = null } }
  get size() { return this.list.length + (this.pendingMove ? 1 : 0) }
  drain() { this._flushMove(); return this.list.splice(0, this.max) }
  clear() { this.list = []; this.pendingMove = null }
}

/** Lo que está pulsado ahora mismo (teclas y botones), para soltarlo todo si se pierde el foco o se acaba el control. */
export class Held {
  constructor() { this.keys = new Set(); this.buttons = new Map() }
  keyDown(code) { this.keys.add(code) }
  keyUp(code) { return this.keys.delete(code) }
  btnDown(b, x, y) { this.buttons.set(b, { x, y }) }
  btnUp(b) { return this.buttons.delete(b) }
  /** Eventos para soltar todo lo pulsado (teclas y botones). */
  releaseAll(last = { x: 0.5, y: 0.5 }) {
    const evs = []
    for (const [b, p] of this.buttons) evs.push({ e: 'u', b, x: p.x ?? last.x, y: p.y ?? last.y })
    for (const c of this.keys) evs.push({ e: 'k', c, d: 0 })
    this.keys.clear(); this.buttons.clear()
    return evs
  }
}

/** Texto de por qué terminó o no se concedió el control (los motivos del protocolo). */
export function whyText(why, who = 'La persona') {
  switch (why) {
    case 'denied': return `${who} ha rechazado el control.`
    case 'blocked': return `${who} no admite peticiones de control ahora mismo.`
    case 'busy': return `${who} ya está atendiendo otra petición.`
    case 'unsupported': return `${who} no puede ceder el control en su sistema.`
    case 'notsharing': return `${who} ya no está compartiendo una pantalla entera.`
    case 'nocall': return 'Hace falta estar en la misma llamada.'
    case 'rate': return 'Has pedido demasiadas veces seguidas: espera un poco.'
    case 'timeout': return `${who} no ha contestado a tiempo.`
    case 'stop': return 'Has soltado el control.'
    case 'host': return `${who} ha cortado el control.`
    case 'lost': return 'Se perdió la conexión: el control se ha cortado.'
    case 'max': return 'Han pasado 30 minutos: el permiso ha caducado. Si hace falta, vuelve a pedirlo.'
    case 'abuse': return 'El control se cortó por un uso anómalo.'
    case 'share': return `${who} ha dejado de compartir la pantalla.`
    case 'call': return 'La llamada ha terminado.'
    case 'banner': case 'error': return 'El control se ha cortado por un fallo en el equipo de la otra persona.'
    case 'quit': return `${who} ha cerrado la aplicación.`
    default: return 'El control ha terminado.'
  }
}
