// Pizarra compartida de la llamada (lógica pura: sin pantalla ni red, para poder probarla a fondo).
//
// Todos los de la llamada dibujan en la misma pizarra. No hay servidor ni quien mande: cada operación viaja a los demás y todos llegan al
// MISMO resultado en cualquier orden de llegada (como las votaciones de la sala):
//   · «s» = un trazo nuevo. Se identifica por (autor, número). El autor es quien lo envía (la conexión), nunca lo que diga el mensaje.
//   · «u» = deshacer: solo se puede deshacer lo PROPIO (la clave lleva el autor de la conexión). Queda anotado aunque el trazo aún no haya llegado.
//   · «c» = borrar todo: lleva, por cada autor, hasta qué número de trazo había visto quien borra. Borra eso y nada más: un trazo que alguien
//     estaba dibujando justo en ese momento (número mayor) se queda. Se combina con el máximo, así que da igual el orden.
//   · «b» = lote para quien llega a la llamada con la pizarra ya empezada (trazos, lo borrado y lo deshecho).
// Todo lo que llega de fuera se valida de forma estricta y con topes; lo que no encaja se descarta.

export const BOARD = {
  w: 1600, h: 900, // coordenadas de la pizarra (16:9); la pantalla las escala
  colors: 8, widths: 3,
  maxPoints: 300, // puntos por trazo
  maxStrokes: 1500, // trazos visibles en total: pasado esto la pizarra está llena
  maxMsgChars: 40000, // un mensaje de pizarra, escrito, no pasa de esto
  batchStrokes: 25, // trazos por lote de sincronía
  rateOps: 80, rateMs: 5000 // por persona: operaciones en esta ventana de tiempo
}
const HEX64 = /^[0-9a-f]{64}$/
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const only = (o, ...keys) => { const own = Object.keys(o); return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k)) }
const int = (n, lo, hi) => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi
const SEQ = 2 ** 31

function cleanPoints(p) {
  if (!Array.isArray(p) || p.length < 1 || p.length > BOARD.maxPoints) return null
  const out = []
  for (const q of p) {
    if (!Array.isArray(q) || q.length !== 2 || !int(q[0], 0, BOARD.w) || !int(q[1], 0, BOARD.h)) return null
    out.push([q[0], q[1]])
  }
  return out
}

/** Un trazo suelto (con autor, para los lotes) → copia limpia o null. */
function cleanStroke(s, withAuthor) {
  if (!isObj(s)) return null
  if (withAuthor ? !only(s, 'a', 'n', 'c', 'w', 'p') || !HEX64.test(s.a) : !only(s, 'n', 'c', 'w', 'p')) return null
  if (!int(s.n, 1, SEQ) || !int(s.c, 0, BOARD.colors - 1) || !int(s.w, 0, BOARD.widths - 1)) return null
  const p = cleanPoints(s.p)
  return p ? { ...(withAuthor ? { a: s.a } : {}), n: s.n, c: s.c, w: s.w, p } : null
}

/** «Hasta dónde llegaba cada autor»: { idAutor: númeroMáximo }, hasta 32 autores. */
function cleanReach(k) {
  if (!isObj(k)) return null
  const keys = Object.keys(k)
  if (keys.length > 32) return null
  const out = {}
  for (const a of keys) { if (!HEX64.test(a) || !int(k[a], 1, SEQ)) return null; out[a] = k[a] }
  return out
}

/** Un mensaje de pizarra de otro equipo → copia limpia `{t:'wb', o, …}` o null. Nunca lanza. */
export function cleanOp(d) {
  try {
    if (!isObj(d) || d.t !== 'wb' || typeof d.o !== 'string') return null
    if (JSON.stringify(d).length > BOARD.maxMsgChars) return null
    switch (d.o) {
      case 's': { if (!only(d, 't', 'o', 'n', 'c', 'w', 'p')) return null; const s = cleanStroke({ n: d.n, c: d.c, w: d.w, p: d.p }, false); return s ? { t: 'wb', o: 's', ...s } : null }
      case 'u': return only(d, 't', 'o', 'n') && int(d.n, 1, SEQ) ? { t: 'wb', o: 'u', n: d.n } : null
      case 'c': { if (!only(d, 't', 'o', 'k')) return null; const k = cleanReach(d.k); return k ? { t: 'wb', o: 'c', k } : null }
      case 'b': {
        if (!only(d, 't', 'o', 'i', 'cl', 'un') || !Array.isArray(d.i) || d.i.length > BOARD.batchStrokes || !Array.isArray(d.un) || d.un.length > 200) return null
        const i = []
        for (const s of d.i) { const c = cleanStroke(s, true); if (!c) return null; i.push(c) }
        const cl = cleanReach(d.cl)
        if (!cl) return null
        const un = []
        for (const u of d.un) { if (!Array.isArray(u) || u.length !== 2 || !HEX64.test(u[0]) || !int(u[1], 1, SEQ)) return null; un.push([u[0], u[1]]) }
        return { t: 'wb', o: 'b', i, cl, un }
      }
      default: return null
    }
  } catch { return null }
}

/** Reduce un trazo a como mucho `max` puntos conservando el primero y el último. */
export function simplify(points, max = BOARD.maxPoints) {
  if (points.length <= max) return points.slice()
  const out = []
  const step = (points.length - 1) / (max - 1)
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * step)])
  return out
}

const keyOf = (a, n) => a + ':' + n

export class Board {
  constructor() {
    this.strokes = new Map() // «autor:n» -> { a, n, c, w, p }
    this.cleared = new Map() // autor -> número hasta el que se ha borrado
    this.undone = new Set() // «autor:n» deshechos
    this.rate = new Map() // persona -> marcas de tiempo recientes
    this.mySeq = 0
  }

  /** ¿Cabe una operación más de esta persona en su ritmo? (para que nadie inunde la pizarra) */
  allow(from, now) {
    let r = this.rate.get(from)
    if (!r) { if (this.rate.size > 64) this.rate.delete(this.rate.keys().next().value); r = []; this.rate.set(from, r) }
    while (r.length && now - r[0] > BOARD.rateMs) r.shift()
    if (r.length >= BOARD.rateOps) return false
    r.push(now)
    return true
  }

  _hidden(a, n) { return this.undone.has(keyOf(a, n)) || n <= (this.cleared.get(a) || 0) }
  get count() { let n = 0; for (const s of this.strokes.values()) if (!this._hidden(s.a, s.n)) n++; return n }
  get isEmpty() { return this.count === 0 }

  /** Trazos visibles, en un orden igual para todos (número y luego autor). */
  visible() {
    return [...this.strokes.values()].filter((s) => !this._hidden(s.a, s.n)).sort((x, y) => x.n - y.n || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0))
  }

  _addStroke(a, s) {
    const k = keyOf(a, s.n)
    if (this.strokes.has(k) || this._hidden(a, s.n)) return false
    if (this.count >= BOARD.maxStrokes) return false // pizarra llena
    this.strokes.set(k, { a, n: s.n, c: s.c, w: s.w, p: s.p.map((q) => [q[0], q[1]]) }) // copia propia: nadie de fuera la toca después
    return true
  }

  _reach(cl) {
    let changed = false
    for (const [a, n] of Object.entries(cl)) if (n > (this.cleared.get(a) || 0)) { this.cleared.set(a, n); changed = true }
    if (changed) for (const [k, s] of this.strokes) if (s.n <= (this.cleared.get(s.a) || 0)) this.strokes.delete(k) // ya no hacen falta
    return changed
  }

  /**
   * Aplica una operación YA LIMPIA (cleanOp) de `from` (la clave de su conexión). Devuelve true si cambió lo que se ve.
   * Para operaciones propias, `from` es tu identificador.
   */
  apply(from, op, now = Date.now()) {
    if (!HEX64.test(from) || !op || !this.allow(from, now)) return false
    switch (op.o) {
      case 's': return this._addStroke(from, op)
      case 'u': {
        const k = keyOf(from, op.n)
        if (this.undone.has(k)) return false
        const was = this.strokes.has(k) && !this._hidden(from, op.n)
        this.undone.add(k)
        this.strokes.delete(k)
        return was
      }
      case 'c': { const before = this.count; this._reach(op.k); return this.count !== before }
      case 'b': {
        let changed = false
        for (const s of op.i) changed = this._addStroke(s.a, s) || changed
        for (const [a, n] of op.un) { const k = keyOf(a, n); if (!this.undone.has(k)) { this.undone.add(k); if (this.strokes.delete(k)) changed = true } }
        const before = this.count
        this._reach(op.cl)
        return changed || this.count !== before
      }
      default: return false
    }
  }

  /** Mi próximo trazo (con mi contador): la operación lista para enviar y aplicar. */
  strokeOp(c, w, points, now = Date.now()) {
    // El número parte de la hora (en segundos) y solo crece: si sales de la llamada y vuelves, tus trazos nuevos no chocan con los viejos
    this.mySeq = Math.max(this.mySeq + 1, Math.floor(now / 1000))
    return { t: 'wb', o: 's', n: this.mySeq, c, w, p: simplify(points) }
  }

  /** Mi último trazo visible (el que «deshacer» quita), o null. */
  lastMine(me) {
    let best = null
    for (const s of this.strokes.values()) if (s.a === me && !this._hidden(s.a, s.n) && (!best || s.n > best.n)) best = s
    return best
  }

  /** «Borrar todo»: hasta qué número de cada autor llega lo que ves ahora. */
  clearOp() {
    const k = {}
    for (const s of this.strokes.values()) if (!k[s.a] || s.n > k[s.a]) k[s.a] = s.n
    for (const [a, n] of this.cleared) if (!k[a] || n > k[a]) k[a] = n
    return { t: 'wb', o: 'c', k }
  }

  /** Lotes (cada uno ya limpio y de tamaño acotado) para dárselos a quien llega a la llamada. [] si no hay nada. */
  snapshot() {
    const vis = this.visible()
    const un = [...this.undone].map((k) => { const i = k.lastIndexOf(':'); return [k.slice(0, i), Number(k.slice(i + 1))] })
    const cl = Object.fromEntries(this.cleared)
    if (!vis.length && !Object.keys(cl).length && !un.length) return []
    const out = []
    for (let i = 0; i < vis.length; i += BOARD.batchStrokes) out.push({ t: 'wb', o: 'b', i: vis.slice(i, i + BOARD.batchStrokes).map((s) => ({ a: s.a, n: s.n, c: s.c, w: s.w, p: s.p })), cl: {}, un: [] })
    // lo borrado y lo deshecho, en lotes aparte (acotados)
    const keys = Object.keys(cl)
    for (let i = 0; i < Math.max(1, Math.ceil(un.length / 200)); i++) out.push({ t: 'wb', o: 'b', i: [], cl: i === 0 ? Object.fromEntries(keys.slice(0, 32).map((a) => [a, cl[a]])) : {}, un: un.slice(i * 200, (i + 1) * 200) })
    return out
  }

  /** Vuelve a empezar (al salir de la llamada). */
  reset() { this.strokes.clear(); this.cleared.clear(); this.undone.clear(); this.rate.clear(); this.mySeq = 0 }
}

/**
 * Un punto de la pantalla → coordenadas de la pizarra. El lienzo se dibuja ENCAJADO (`object-fit: contain`) en su caja: si la caja no es
 * 16:9 (ventana baja), la pizarra queda centrada con barras y el ratón hay que medirlo dentro de la parte pintada, no de la caja.
 * @param {{left:number,top:number,width:number,height:number}} rect caja del lienzo en pantalla
 */
export function toBoard(rect, clientX, clientY) {
  const k = Math.min(rect.width / BOARD.w, rect.height / BOARD.h)
  if (!(k > 0)) return [0, 0]
  const w = BOARD.w * k; const h = BOARD.h * k
  const x = ((clientX - rect.left - (rect.width - w) / 2) / w) * BOARD.w
  const y = ((clientY - rect.top - (rect.height - h) / 2) / h) * BOARD.h
  return [Math.max(0, Math.min(BOARD.w, Math.round(x))), Math.max(0, Math.min(BOARD.h, Math.round(y)))]
}
