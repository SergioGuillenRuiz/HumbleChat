// Quién debería alojar una partida: lógica pura (sin pantalla ni red) a partir de las latencias que cuenta cada equipo.
//
// Cada jugador se conecta DIRECTAMENTE al anfitrión (así funciona «Jugar juntos»), así que lo que importa de un candidato es lo lejos que
// queda de CADA uno de los demás: el que peor lo tenga es el que más sufre (el máximo), pero también cuenta el conjunto (la media).
//   puntuación = 0,6 · máximo + 0,4 · media          (menos es mejor)
// Lo que cuenta cada equipo es declarativo: para que quien quiera quedar bien no pueda mentir en su favor, de cada enlace se usa lo MÁS
// PESIMISTA que digan sus dos extremos. Es una recomendación, nunca una orden.

export const W_MAX = 0.6
export const W_MEAN = 0.4
export const MISSING_PENALTY = 1000 // por cada jugador del que no se sabe nada (no hay conexión directa o aún no hay medida)
const ID = /^[0-9a-f]{64}$/

const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 60000
const get = (matrix, a, b) => { const v = matrix.get(a)?.get?.(b); return finite(v) ? v : null }

/** Latencia entre dos equipos según lo que dicen sus dos extremos: el valor más pesimista, o null si ninguno la ha medido. */
export function pair(matrix, a, b) {
  const x = get(matrix, a, b)
  const y = get(matrix, b, a)
  if (x !== null && y !== null) return Math.max(x, y)
  return x ?? y
}

/** Nota de una latencia, para el color y el texto. */
export function grade(ms) {
  if (!finite(ms)) return 'desconocida'
  if (ms < 40) return 'excelente'
  if (ms < 80) return 'buena'
  if (ms < 150) return 'jugable'
  return 'alta'
}

/** Cargas muy altas restan: aunque la red sea buena, alojar con el procesador al límite se nota. */
export function loadPenalty(load) {
  if (!(typeof load === 'number' && Number.isFinite(load))) return 0
  return load > 85 ? 40 : load > 70 ? 20 : 0
}

/**
 * Ordena a los candidatos de mejor a peor.
 * @param {object} o
 * @param {string[]} o.players quienes van a jugar (los candidatos son ellos mismos: solo puede alojar uno que juega)
 * @param {Map<string, Map<string, number>>} o.matrix de → (a → ms), como lo cuenta cada equipo (incluido el mío)
 * @param {Map<string, number>} [o.loads] carga de cada equipo, 0..100
 * @returns {Array<{id:string, score:number, max:number|null, mean:number|null, rtts:Record<string, number|null>, missing:string[], load:number|null, complete:boolean}>}
 */
export function rank({ players, matrix, loads = new Map() }) {
  const ids = [...new Set((players || []).filter((p) => typeof p === 'string' && ID.test(p)))]
  const out = ids.map((h) => {
    const rtts = {}
    const known = []
    const missing = []
    for (const x of ids) {
      if (x === h) continue
      const ms = pair(matrix, h, x)
      rtts[x] = ms
      if (ms === null) missing.push(x); else known.push(ms)
    }
    const max = known.length ? Math.max(...known) : null
    const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : null
    const load = loads.has(h) && finite(loads.get(h)) ? loads.get(h) : null
    const base = known.length ? W_MAX * max + W_MEAN * mean : 0
    const score = base + loadPenalty(load) + missing.length * MISSING_PENALTY
    return { id: h, score: Math.round(score * 10) / 10, max, mean: mean === null ? null : Math.round(mean * 10) / 10, rtts, missing, load, complete: missing.length === 0 }
  })
  return out.sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) // empates: siempre el mismo orden
}

/** El mejor candidato del que se sabe todo, o null si no hay datos suficientes (menos de dos jugadores, o a todos les falta alguien). */
export function best(ranking) {
  if (!ranking || ranking.length < 2) return null
  return ranking.find((r) => r.complete) || null
}

/**
 * Arma la matriz con lo que sabe esta aplicación: mi tabla y las que han contado los demás (`view` de core/lat.js).
 * @param {{me:string, mine:Record<string,number>, load?:number|null, reports:Array<{id:string, rtt:Record<string,number>, load:number|null}>}} v
 */
export function fromView(v) {
  const matrix = new Map()
  const loads = new Map()
  const row = (obj) => { const m = new Map(); for (const [k, n] of Object.entries(obj || {})) if (ID.test(k) && finite(n)) m.set(k, n); return m }
  if (v && ID.test(v.me || '')) {
    matrix.set(v.me, row(v.mine))
    if (finite(v.load)) loads.set(v.me, v.load)
  }
  for (const r of v?.reports || []) {
    if (!ID.test(r?.id || '') || r.id === v.me) continue
    matrix.set(r.id, row(r.rtt))
    if (finite(r.load)) loads.set(r.id, r.load)
  }
  return { matrix, loads }
}
