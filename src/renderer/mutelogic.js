// Silenciar salas, canales y conversaciones directas (lógica pura, sin pantalla). Es una preferencia LOCAL: no se replica ni
// se firma, solo decide qué te avisa a ti.
//   · niveles: `all` (todo, por defecto), `mentions` (solo menciones y directos) y `off` (nada);
//   · una sala puede tener nivel; un canal (o un directo) puede fijar el suyo, que gana al de la sala; sin nivel propio hereda;
//   · `all` explícito en un canal lo «des-silencia» dentro de una sala silenciada.
// Las claves son `<sala>` y `<sala>|<canal>` (un directo es el canal `dm:<id>`).

export const LEVELS = ['all', 'mentions', 'off']
export const LEVEL_LABEL = { all: 'Todo', mentions: 'Solo menciones', off: 'Nada' }

export const keyOf = (room, ch) => (ch ? `${room}|${ch}` : String(room))
const valid = (l) => LEVELS.includes(l)

/** Nivel que se aplica a un canal de una sala (el propio, si lo hay; si no, el de la sala; si no, todo). */
export function levelOf(mutes, room, ch) {
  if (ch) { const c = mutes?.[keyOf(room, ch)]; if (valid(c)) return c }
  const r = mutes?.[keyOf(room)]
  return valid(r) ? r : 'all'
}

/** ¿Un mensaje (con o sin mención a ti) cuenta como no leído / avisa, con este nivel? */
export const counts = (level, mentioned) => level === 'all' || (level === 'mentions' && !!mentioned)

/** Copia de `mutes` con el nivel de una sala (`ch` vacío) o canal cambiado. `null` borra el nivel propio (el canal vuelve a heredar). */
export function withLevel(mutes, room, ch, level) {
  const out = { ...(mutes || {}) }
  const k = keyOf(room, ch)
  // En una sala, «todo» es lo normal: no hace falta guardarlo. En un canal sí (puede des-silenciar dentro de una sala callada).
  if (level == null || !valid(level) || (!ch && level === 'all')) delete out[k]
  else out[k] = level
  return out
}

/** Quita lo que ya no existe (salas que se dejaron) y lo que no es un nivel válido. */
export function prune(mutes, roomIds) {
  const ids = new Set(roomIds)
  const out = {}
  for (const [k, v] of Object.entries(mutes || {})) {
    if (!valid(v)) continue
    if (ids.has(k.split('|')[0])) out[k] = v
  }
  return out
}

/**
 * Lo no leído de una sala que NO se está viendo, según lo que cada canal permite contar.
 * `r.chans` (de la aplicación principal): { canal: [mensajes, menciones] }. Sin él se usan los totales de la sala.
 * @returns {{unread:number, mentions:number}}
 */
export function roomCounts(mutes, r) {
  if (!r.chans || typeof r.chans !== 'object') {
    const lv = levelOf(mutes, r.id)
    return { unread: lv === 'all' ? r.unread : lv === 'mentions' ? r.mentions : 0, mentions: lv === 'off' ? 0 : r.mentions }
  }
  let unread = 0
  let mentions = 0
  for (const [ch, pair] of Object.entries(r.chans)) {
    const [u, m] = Array.isArray(pair) ? pair : [0, 0]
    const lv = levelOf(mutes, r.id, ch)
    if (lv === 'off') continue
    unread += lv === 'all' ? u : m
    mentions += m
  }
  return { unread, mentions }
}
