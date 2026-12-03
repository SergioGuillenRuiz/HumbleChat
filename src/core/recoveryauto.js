'use strict'
// Recuperar la cuenta con amigos, SIN que la persona tenga que hacer nada: el planificador que reparte la cuenta entre los amigos que ya están
// conectados y la mantiene al día. La criptografía y los mensajes viven en recoverymgr.js (a mano, con «Avanzado», se sigue pudiendo elegir).
//
//  · Sin reparto: en cuanto haya 2 amigos que lleven un rato conectados seguidos (SETTLE_MS: que no sea alguien que pasaba por ahí), se prepara
//    con hasta 5 (con 5, bastan 3). Los que ya están al día guardan su parte sin preguntar (`mgr.autoKeep`).
//  · Con reparto: se vigila y se repara solo. Un amigo que rechazó, que ya no es miembro, que lleva 30 días sin aparecer o que no contestó en
//    3 días se sustituye por otro conectado; si se fue la sala por la que se repartió, se pasa a otra; si empezó con 2 y ya hay 3, se amplía.
//    El reparto anterior se conserva hasta que el nuevo esté completo (`replace: 'later'`): nunca se queda la cuenta sin recuperación.
//  · Como mucho una preparación cada GAP_MS (no se hace nada sin parar si alguien entra y sale de la sala).
// Sin Electron ni temporizadores: `tick()` lo llama quien lo monta (y las pruebas), y todos los plazos se pueden ACORTAR (`limits`).
const R = require('./recovery')

const DEFAULTS = Object.freeze({
  TICK_MS: 60_000,
  SETTLE_MS: 10 * 60_000, // un amigo cuenta cuando lleva este rato conectado seguido
  GAP_MS: 3600_000, // entre dos preparaciones automáticas
  GONE_MS: 30 * 24 * 3600_000, // un amigo que lleva tanto sin aparecer se sustituye
  STUCK_MS: 3 * 24 * 3600_000, // si alguien no ha contestado en este tiempo, se busca a otro
  UPGRADE_UNDER: 3, // con menos amigos que estos, si hay más conectados se amplía
  TARGET_N: 5
})

/** Solo se pueden acortar los plazos (pruebas), nunca alargarlos ni cambiar las cantidades. */
function tighten(base, extra) {
  const out = { ...base }
  if (!extra || typeof extra !== 'object') return out
  for (const k of ['TICK_MS', 'SETTLE_MS', 'GAP_MS', 'GONE_MS', 'STUCK_MS']) if (Number.isFinite(extra[k]) && extra[k] >= 0) out[k] = Math.min(base[k], extra[k])
  return out
}

class RecoveryAuto {
  /**
   * @param {object} o
   * @param {import('./recoverymgr').Recovery} o.mgr
   * @param {() => Array<{id:string}>} o.getRooms
   * @param {(id:string) => import('./node').ChatNode|null} o.getNode
   * @param {() => boolean} [o.enabled]
   */
  constructor({ mgr, getRooms, getNode, enabled = () => true, now = Date.now, limits }) {
    Object.assign(this, { mgr, getRooms, getNode, enabled, now })
    this.limits = tighten(DEFAULTS, limits)
    this.since = new Map() // sala -> (amigo -> desde cuándo está conectado seguido)
    this.busy = false
    this.last = { state: 'idle', candidates: 0 }
  }

  /** Estado para la interfaz: `off` (desactivada), `wait` (faltan amigos conectados), `ok`, `setup` (acaba de prepararse), `repair`, `manual` (la eligió la persona). */
  view() { return { enabled: !!this._enabled(), ...this.last } }

  _enabled() { try { return this.enabled() } catch { return false } }

  /** Amigos conectados ahora en la sala, que son miembros. */
  _present(node) {
    const out = new Set()
    if (!node || node.stopped || node._pending()) return out
    for (const [id, p] of node.peers) if (p.ready && !p.closed && !p.limited && id !== node.id && this.mgr._isMember(node, id)) out.add(id)
    return out
  }

  /** Mira todas las salas y apunta desde cuándo lleva cada amigo conectado seguido. */
  _scan() {
    const t = this.now()
    const out = new Map()
    const seen = new Set()
    for (const room of this.getRooms() || []) {
      if (!room || typeof room.id !== 'string') continue
      const node = this.getNode(room.id)
      const present = this._present(node)
      const prev = this.since.get(room.id) || new Map()
      const next = new Map()
      for (const id of present) next.set(id, prev.get(id) ?? t)
      this.since.set(room.id, next)
      seen.add(room.id)
      out.set(room.id, { node, present, settled: [...present].filter((id) => t - next.get(id) >= this.limits.SETTLE_MS), since: next })
    }
    for (const k of [...this.since.keys()]) if (!seen.has(k)) this.since.delete(k)
    return out
  }

  /** De más a menos conveniente: primero los que la persona ha verificado, luego los que llevan más rato conectados. */
  _rank(ids, since, verified) {
    return [...ids].sort((a, b) => (!!verified[b] - !!verified[a]) || ((since.get(a) ?? 0) - (since.get(b) ?? 0)) || (a < b ? -1 : 1))
  }

  /** La mejor sala para repartir: la que tiene más amigos firmes (los que ya llevan la cuenta cuentan primero). */
  _bestRoom(scan, prefer) {
    let best = null
    for (const [room, s] of scan) {
      if (!s.node) continue
      const score = s.settled.length * 2 + (room === prefer ? 1 : 0)
      if (s.settled.length && (!best || score > best.score)) best = { room, score, ...s }
    }
    return best
  }

  async tick() {
    if (this.busy) return 'busy'
    this.busy = true
    try {
      if (!this._enabled()) return this._set('off')
      const scan = this._scan()
      const o = this.mgr.data.owner
      const t = this.now()
      const verified = this.mgr.verified || {}
      const gapOk = t - (this.mgr.data.autoAt || 0) >= this.limits.GAP_MS

      // ── Sin reparto: se prepara en cuanto haya 2 amigos firmes ──
      if (!o) {
        const best = this._bestRoom(scan)
        const n = best ? best.settled.length : 0
        this.last = { state: 'wait', candidates: n }
        if (!best || n < R.LIMITS.MIN_N || !gapOk) return 'wait'
        const ids = this._rank(best.settled, best.since, verified).slice(0, this.limits.TARGET_N)
        await this.mgr.setup({ room: best.room, custodians: ids, verified, replace: 'later', auto: true })
        return this._set('setup', ids.length)
      }

      // ── Con reparto: se vigila (el que la persona eligió a mano en «Avanzado» se respeta tal cual) ──
      if (o.manual) return this._set('manual', 0)
      const inRoom = scan.get(o.room)
      const roomNode = inRoom?.node
      const roomGone = !roomNode || roomNode._pending()
      if (inRoom) this.mgr.touchSeen(inRoom.present)
      const stuck = t - o.at > this.limits.STUCK_MS
      const goneFor = (c) => t - (c.seen || o.at) > this.limits.GONE_MS
      const isMember = (c) => !roomGone && this.mgr._isMember(roomNode, c.id)
      const sick = o.custodians.filter((c) => c.st === 'no' || !isMember(c) || goneFor(c) || (stuck && c.st === 'wait'))
      const ready = o.custodians.every((c) => c.st === 'ok')
      const upgrade = ready && !sick.length && o.n < this.limits.UPGRADE_UNDER
      this.last = { state: 'ok', candidates: inRoom ? inRoom.settled.length : 0 }
      if (!sick.length && !upgrade && !roomGone) return 'ok'

      // quién se queda y a quién se añade (en la misma sala si se puede; si no, en la que tenga más amigos)
      const best = roomGone ? this._bestRoom(scan) : this._bestRoom(scan, o.room)
      if (!best) return this._set('repair', 0)
      const room = !roomGone && inRoom.settled.length ? o.room : best.room // sin amigos firmes en la de siempre, a otra
      const target = room === o.room ? inRoom : scan.get(room)
      const badIds = new Set(sick.map((c) => c.id))
      const keep = o.custodians.filter((c) => !badIds.has(c.id) && this.mgr._isMember(target.node, c.id)).map((c) => c.id)
      const fresh = this._rank(target.settled.filter((id) => !keep.includes(id)), target.since, verified)
      const plan = [...keep, ...fresh].slice(0, this.limits.TARGET_N)
      const cur = new Set(o.custodians.map((c) => c.id))
      const same = plan.length === cur.size && plan.every((id) => cur.has(id))
      // sin nadie nuevo que poner no se gana nada: un reparto con un amigo menos sigue valiendo si aún llegan las partes
      const worthIt = !same && plan.length >= R.LIMITS.MIN_N && (fresh.length > 0 || roomGone) && (upgrade ? plan.length >= this.limits.UPGRADE_UNDER : true)
      if (!worthIt || !gapOk) return this._set(sick.length || roomGone ? 'repair' : 'ok', fresh.length)
      await this.mgr.setup({ room, custodians: plan, verified, replace: 'later', auto: true })
      return this._set('repair', fresh.length)
    } catch (e) {
      this.last = { state: 'error', candidates: 0, error: String(e?.message || e) }
      return 'error'
    } finally { this.busy = false }
  }

  _set(state, candidates = 0) { this.last = { state, candidates }; return state }
}

module.exports = { RecoveryAuto, DEFAULTS, tighten }
