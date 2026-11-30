// Silenciar salas, canales y directos: menú, cambio de nivel y su efecto sobre lo no leído (la lógica pura está en mutelogic.js).
import { state, bus } from '../state.js'
import { store } from '../util.js'
import { LEVELS, LEVEL_LABEL, levelOf, withLevel, keyOf, counts } from '../mutelogic.js'

/** ¿Tiene este canal (o esta sala, sin `ch`) algún silencio aplicado? Sirve para atenuarlo en la lista. */
export const isMuted = (room, ch) => levelOf(state.mutes, room, ch) !== 'all'

/** Lo ya marcado como no leído en la sala activa se ajusta al nuevo nivel (lo silenciado deja de contar al momento). */
function applyToActive() {
  for (const ch of [...state.unread]) {
    const lv = levelOf(state.mutes, state.roomId, ch)
    if (!counts(lv, (state.mentions.get(ch) || 0) > 0)) state.unread.delete(ch)
  }
  for (const ch of [...state.mentions.keys()]) {
    if (levelOf(state.mutes, state.roomId, ch) === 'off') state.mentions.delete(ch)
  }
}

/** `ch` vacío = la sala. `level` null = el canal vuelve a heredar el de la sala. */
export function setMute(room, ch, level) {
  state.mutes = withLevel(state.mutes, room, ch, level)
  store('mutes', state.mutes)
  if (room === state.roomId) applyToActive()
  bus.emit('unread')
  bus.emit('rooms')
}

/** Entradas de menú contextual para elegir qué avisa una sala, un canal o un directo. */
export function muteItems(room, ch) {
  const own = state.mutes[keyOf(room, ch)]
  const cur = LEVELS.includes(own) ? own : ch ? null : 'all'
  const mark = (on) => (on ? '✓ ' : ' ')
  return [
    ...(ch ? [{ label: mark(cur === null) + 'Avisos: como la sala', onclick: () => setMute(room, ch, null) }] : []),
    ...LEVELS.map((l) => ({ label: mark(cur === l) + 'Avisos: ' + LEVEL_LABEL[l].toLowerCase(), onclick: () => setMute(room, ch, l) }))
  ]
}
