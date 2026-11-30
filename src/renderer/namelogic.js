// Nombres que no se pueden confundir (lógica pura, sin pantalla). Las conexiones y los mensajes ya están atados a la clave de cada
// persona; lo que se puede confundir a simple vista es el NOMBRE. Se compara una «clave» del nombre sin mayúsculas, tildes, espacios,
// signos ni letras que se parecen (0/o, 1/l/i, rn/m, letras cirílicas o griegas parecidas), de modo que «Ana», «ANA», «Aná»,
// «A n a» o «Аna» (con una А cirílica) son el mismo nombre.

const LOOK = {
  0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', 7: 't', i: 'l',
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'l', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ı: 'l', ӏ: 'l',
  ο: 'o', α: 'a', ε: 'e', ν: 'v', ρ: 'p', τ: 't', κ: 'k', ι: 'l', υ: 'u'
}

/** Clave de comparación de un nombre ('' si no tiene letras ni cifras). */
export function nameKey(name) {
  const s = String(name ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/rn/g, 'm').replace(/vv/g, 'w')
  return [...s].map((c) => LOOK[c] ?? c).join('')
}

/** El nombre propio de un miembro (sin el sufijo que añade la interfaz si hay choque). */
export const rawName = (m) => m.rawName ?? m.name

/** Miembros (distintos de `selfId`) cuyo nombre se confunde con `name`. */
export function clashes(name, members, selfId = null) {
  const k = nameKey(name)
  if (!k) return []
  return members.filter((m) => m.id !== selfId && nameKey(rawName(m)) === k)
}

/**
 * Si dos miembros se llaman igual (o casi), a TODOS los del choque se les añade `#` y 4 letras de su identidad, así que nunca se ven dos
 * iguales aunque alguien se salte la comprobación. Devuelve la lista con `name` ajustado y `rawName` con el original.
 */
export function disambiguate(members) {
  const groups = new Map()
  for (const m of members) {
    const k = nameKey(rawName(m))
    if (!k) continue
    ;(groups.get(k) || groups.set(k, []).get(k)).push(m)
  }
  const dup = new Set()
  for (const g of groups.values()) if (g.length > 1) for (const m of g) dup.add(m.id)
  return members.map((m) => (dup.has(m.id) ? { ...m, rawName: rawName(m), name: `${rawName(m)} #${m.id.slice(0, 4)}` } : m))
}
