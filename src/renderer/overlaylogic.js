// Superposición de «quién habla» (lógica pura: sin pantalla ni sistema, para poder probarla).
// Decide qué filas enseñar: en el modo «solo quien habla» (por defecto) salen los que hablan, y un instante más después de callar para que
// no parpadeen; en el modo «todos» sale cada persona de la llamada con el que habla resaltado. Los más recientes primero, con un tope.

export const OVERLAY = { maxRows: 8, holdMs: 1500, modes: ['speaking', 'all'], corners: ['tl', 'tr', 'bl', 'br'], sizes: ['s', 'm', 'l'] }

/**
 * @param {{members:Array<{id:string,name:string,av?:string,color?:string,online?:boolean,voice?:{ch?:string}}>, ch:string|null, speaking:Set<string>,
 *   mode:string, now:number, held:Map<string,number>, colorOf:(id:string)=>string}} o
 *   held: id -> última vez que se le oyó (se devuelve una copia nueva: no se muta la recibida).
 * @returns {{rows:Array<{n:string,c:string,s:0|1,a:string}>, more:number, held:Map<string,number>}}
 */
export function overlayRows(o) {
  const { members, ch, speaking, mode, now, colorOf } = o
  const held = new Map()
  for (const [id, at] of o.held || []) if (now - at < 60000) held.set(id, at) // se olvida a quien lleva un minuto callado
  if (!ch) return { rows: [], more: 0, held }
  const inCall = (members || []).filter((m) => m && m.voice?.ch === ch && (m.online !== false))
  for (const m of inCall) if (speaking?.has(m.id)) held.set(m.id, now)
  const talking = (m) => !!speaking?.has(m.id)
  const recent = (m) => now - (held.get(m.id) ?? -Infinity) < OVERLAY.holdMs
  let list = mode === 'all' ? inCall : inCall.filter((m) => talking(m) || recent(m))
  list = list.slice().sort((a, b) => (talking(b) - talking(a)) || ((held.get(b.id) ?? -1) - (held.get(a.id) ?? -1)) || String(a.name).localeCompare(String(b.name)))
  const rows = list.slice(0, OVERLAY.maxRows).map((m) => ({ n: String(m.name || '?'), c: colorOf(m.id || m.name || '?'), s: talking(m) ? 1 : 0, a: typeof m.av === 'string' ? m.av : '' }))
  return { rows, more: Math.max(0, list.length - OVERLAY.maxRows), held }
}

/** Un valor guardado (o de una versión anterior, o inventado) → uno válido. */
export const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt)
