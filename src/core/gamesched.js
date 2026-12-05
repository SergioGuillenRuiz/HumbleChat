'use strict'
// Encendido programado de un servidor de juego (PURO: sin Electron, sin temporizadores y sin leer el reloj; todo recibe «ahora»).
//
// Una programación es `{ on, days, at, forMin }`:
//  · `days`: máscara de 7 bits con el número de día de JavaScript (bit 0 = domingo … bit 6 = sábado),
//  · `at`: minuto del día en HORA LOCAL del equipo (0 a 1439; 1200 = 20:00),
//  · `forMin`: cuánto debe estar encendido (0 = sin hora de apagado: ya lo apagan «cuando no haya nadie» o la persona).
//
// Reglas pensadas para que nada ocurra por sorpresa:
//  · enciende dentro de una VENTANA tras la hora (Pchat pudo estar cerrado o el equipo suspendido un momento) y solo UNA vez por día y hora
//    (`key`): si la persona lo apaga a mano dentro de la ventana, no se vuelve a encender;
//  · la ventana nunca es más larga que la duración pedida (no se enciende algo que ya tendría que estar apagado);
//  · a la hora de apagar, si hay gente dentro y el juego sabe contarla, espera un rato de cortesía antes de cortar.
const MIN = 60_000
const WINDOW_MIN = 15
const GRACE_MIN = 30

const DEFAULT = Object.freeze({ on: false, days: 0, at: 1200, forMin: 0 })
const int = (v, lo, hi, d) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : d)

/** Normaliza una programación (con un valor no válido se queda lo que había). */
function cleanSchedule(s, base = DEFAULT) {
  const o = { on: base?.on === true, days: int(base?.days, 0, 127, 0), at: int(base?.at, 0, 1439, 1200), forMin: int(base?.forMin, 0, 1440, 0) }
  if (s && typeof s === 'object') {
    if (typeof s.on === 'boolean') o.on = s.on
    if ('days' in s) o.days = int(s.days, 0, 127, o.days)
    if ('at' in s) o.at = int(s.at, 0, 1439, o.at)
    if ('forMin' in s) o.forMin = int(s.forMin, 0, 1440, o.forMin)
  }
  return o
}

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
/** El instante (hora local) del minuto `min` de ese día; construido por fecha para no equivocarse con los cambios de hora. */
const instant = (day, min) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(min / 60), min % 60, 0, 0).getTime()

/**
 * ¿Toca encender ahora? `now` es un Date; `last` la clave de la última vez que se atendió (o '').
 * Devuelve `{ due, key, startMs }` (`due` es false si ya se atendió esa hora o no estamos en la ventana).
 */
function startDue(s, now, last = '', { windowMin = WINDOW_MIN } = {}) {
  if (!s || s.on !== true || !s.days) return { due: false }
  const t = now.getTime()
  for (const back of [0, 1]) { // hoy y ayer: la ventana de las 23:55 llega hasta pasada la medianoche
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)
    if (!(s.days & (1 << day.getDay()))) continue
    const startMs = instant(day, s.at)
    const win = Math.min(windowMin * MIN, s.forMin > 0 ? s.forMin * MIN : Infinity)
    if (t < startMs || t >= startMs + win) continue
    const key = `${dayKey(day)}@${s.at}`
    return { due: key !== last, key, startMs }
  }
  return { due: false }
}

/** El próximo encendido programado (ms) a partir de `now`, o null (para enseñar «Próximo encendido: …»). */
function nextStart(s, now) {
  if (!s || s.on !== true || !s.days) return null
  const t = now.getTime()
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead)
    if (!(s.days & (1 << day.getDay()))) continue
    const startMs = instant(day, s.at)
    if (startMs > t) return startMs
  }
  return null
}

/**
 * ¿Toca apagar lo que encendió la programación? `online` solo cuenta si `known` (el juego sabe cuánta gente hay);
 * con gente dentro se espera hasta `graceMin` minutos pasada la hora.
 */
function stopDue({ stopAt, now, online = 0, known = false }, { graceMin = GRACE_MIN } = {}) {
  if (!Number.isFinite(stopAt) || !stopAt || now < stopAt) return false
  if (known && online > 0 && now < stopAt + graceMin * MIN) return false
  return true
}

module.exports = { DEFAULT, WINDOW_MIN, GRACE_MIN, cleanSchedule, startDue, nextStart, stopDue, dayKey }
