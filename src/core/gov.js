'use strict'
// Gobierno de la sala: nadie manda, todo se decide votando.
//
// Todos los miembros tienen el mismo rango. Nadie puede echar, callar ni silenciar a nadie por su cuenta: hay que proponerlo y
// que lo apruebe MÁS DE LA MITAD de los votantes (sin contar al afectado). Quien no está puede elegir un representante y su voto
// va con él (democracia líquida: se puede cambiar en cualquier momento, y un voto directo siempre gana al del representante).
//
// Todo son eventos firmados dentro del registro de la sala (t: 'gov'), y el estado se DERIVA de ellos con una función pura:
// mismos eventos, mismo resultado en todos los equipos, lleguen en el orden que lleguen. Este fichero no sabe nada de red ni
// de disco; el nodo (node.js) lo usa para aplicar las decisiones.
//
// Eventos (campo k):
//   gen   {ms}            constitución: los primeros votantes (la raíz de confianza; ver `anchor`)
//   inv   {nonce}         un miembro crea una invitación (el código que da a un amigo lleva su nonce)
//   join  {nonce}         quien entra con esa invitación: queda dado de alta (sin votar durante la prueba)
//   aval  {w}             un miembro da de alta a quien entró sin invitación («visitante»)
//   dele  {w|null}        elijo representante (o lo quito)
//   prop  {s,w,d,x}       propuesta: echar · callar · silenciar · levantar (callar|silenciar) · llave (renovarla)
//   vote  {p,y}           voto a favor o en contra de la propuesta p
//   epoch {p,box}         la llave nueva tras una decisión que la renueva, sellada para cada miembro que se queda
const crypto = require('crypto')

const HEX64 = /^[0-9a-f]{64}$/
const HEX16 = /^[0-9a-f]{16}$/
const EVENT_ID = /^[0-9a-f]{64}:\d{1,10}$/
const B64 = /^[A-Za-z0-9+/]+={0,2}$/

const H = 3600 * 1000
const DEFAULTS = {
  PROBATION_MS: 24 * H, // un miembro nuevo no vota hasta pasado este tiempo desde que lo dio de alta quien lo invitó
  TTL_MS: 7 * 24 * H, // una propuesta sin aprobar caduca a los 7 días
  MIN_ELECTORATE: 2, // con menos votantes (sin contar al afectado) nadie puede sancionar a nadie
  MAX_OPEN: 3, // propuestas abiertas a la vez por persona
  DEPTH: 8, // cadena máxima de representantes
  DURATIONS: [10 * 60 * 1000, H, 24 * H, 7 * 24 * H, 0], // callar/silenciar: 10 min, 1 h, 1 día, 7 días o hasta que se levante (0)
  TURN_MS: 20 * 1000, // entre un turno y el siguiente para publicar la llave nueva
  GRACE_MS: 30 * 24 * H // cuánto se sigue escuchando la llave anterior para entregar la nueva a quien estaba ausente
}
const MAX_MEMBERS = 200
const SANCTIONS = new Set(['echar', 'callar', 'silenciar', 'levantar', 'llave'])
const TIMED = new Set(['callar', 'silenciar'])

const idOf = (ev) => `${ev.a}:${ev.n}`
const cmp = (x, y) => x.ts - y.ts || (idOf(x) < idOf(y) ? -1 : idOf(x) > idOf(y) ? 1 : 0)
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const uniqSorted = (ids) => [...new Set(ids)].sort()

// ───────────── Validación de los campos de un evento gov (la usa el registro) ─────────────

/** Los campos normalizados de un evento gov, o null si no vale. */
function cleanGov(e) {
  const out = { k: e.k }
  switch (e.k) {
    case 'gen':
      if (!Array.isArray(e.ms) || e.ms.length < 1 || e.ms.length > MAX_MEMBERS || !e.ms.every((x) => typeof x === 'string' && HEX64.test(x))) return null
      out.ms = uniqSorted(e.ms)
      return out
    case 'inv':
    case 'join':
      if (typeof e.nonce !== 'string' || !HEX16.test(e.nonce)) return null
      out.nonce = e.nonce
      return out
    case 'aval':
      if (typeof e.w !== 'string' || !HEX64.test(e.w)) return null
      out.w = e.w
      return out
    case 'dele':
      if (e.w === undefined || e.w === null) { out.w = null; return out }
      if (typeof e.w !== 'string' || !HEX64.test(e.w)) return null
      out.w = e.w
      return out
    case 'prop': {
      if (!SANCTIONS.has(e.s)) return null
      out.s = e.s
      if (e.s === 'llave') out.w = null
      else {
        if (typeof e.w !== 'string' || !HEX64.test(e.w)) return null
        out.w = e.w
      }
      out.d = 0
      if (TIMED.has(e.s)) {
        if (!DEFAULTS.DURATIONS.includes(e.d)) return null
        out.d = e.d
      }
      if (e.s === 'levantar') {
        if (!TIMED.has(e.x)) return null
        out.x = e.x
      }
      return out
    }
    case 'vote':
      if (typeof e.p !== 'string' || !EVENT_ID.test(e.p) || typeof e.y !== 'boolean') return null
      out.p = e.p
      out.y = e.y
      return out
    case 'epoch': {
      if (typeof e.p !== 'string' || !EVENT_ID.test(e.p) || !Array.isArray(e.box) || e.box.length < 1 || e.box.length > MAX_MEMBERS) return null
      const seen = new Set()
      for (const b of e.box) {
        if (!Array.isArray(b) || b.length !== 2 || !HEX64.test(b[0]) || typeof b[1] !== 'string' || b[1].length < 40 || b[1].length > 400 || !B64.test(b[1]) || seen.has(b[0])) return null
        seen.add(b[0])
      }
      out.p = e.p
      out.box = e.box.map((b) => [b[0], b[1]]).sort((x, y) => (x[0] < y[0] ? -1 : 1))
      return out
    }
    default: return null
  }
}

// ───────────── Derivación del estado ─────────────

/**
 * Estado de gobierno a partir de TODOS los eventos conocidos (los que no son gov se ignoran).
 * @param {object[]} all eventos del registro
 * @param {object} [o]
 * @param {string|null} [o.pinnedGen] id del evento de constitución ya fijado por este equipo
 * @param {string|null} [o.anchor] huella (16 hex) del evento de constitución que trae la invitación con la que se entró
 * @param {number} [o.now]
 * @param {object} [o.cfg] tiempos (pruebas)
 */
function derive(all, { pinnedGen = null, anchor = null, now = Date.now(), cfg = {} } = {}) {
  const C = { ...DEFAULTS, ...cfg }
  const evs = all.filter((e) => e.t === 'gov').sort(cmp)
  let gen = null
  if (pinnedGen) gen = evs.find((e) => e.k === 'gen' && idOf(e) === pinnedGen) || null
  else gen = evs.find((e) => e.k === 'gen' && e.ms.includes(e.a) && (!anchor || sha(idOf(e)).slice(0, 16) === anchor)) || null

  const S = {
    governed: !!gen,
    genesis: gen ? { id: idOf(gen), ts: gen.ts, by: gen.a } : null,
    members: new Map(), // id -> { since, votingFrom, via, by }
    expelled: new Map(), // id -> { at, p }
    proposals: new Map(), // id -> propuesta
    sanctions: [], // callar / silenciar: { kind, w, from, until, p }
    epochs: [],
    delegations: new Map(), // id -> { to, ts }
    invites: new Map(), // nonce -> { a, ts, used }
    now,
    cfg: C
  }
  if (!gen) return S
  for (const id of gen.ms) S.members.set(id, { since: gen.ts, votingFrom: gen.ts, via: 'gen', by: gen.a })

  const isMember = (id) => S.members.has(id) && !S.expelled.has(id)
  const isVoter = (id, t) => isMember(id) && S.members.get(id).votingFrom <= t
  const electorate = (t, target) => [...S.members.keys()].filter((id) => id !== target && isVoter(id, t)).sort()

  function resolveVote(P, v) {
    const seen = new Set([v])
    let cur = v
    for (let depth = 0; depth <= C.DEPTH; depth++) {
      const d = P.votes.get(cur)
      if (d) return { y: d.y, via: cur === v ? null : cur }
      const to = S.delegations.get(cur)?.to
      if (!to || seen.has(to) || !P.Eset.has(to) || S.expelled.has(to)) return null
      seen.add(to)
      cur = to
    }
    return null
  }

  function count(P) {
    let yes = 0
    let no = 0
    P.how = new Map()
    for (const v of P.E) {
      const r = resolveVote(P, v)
      if (r) { P.how.set(v, { y: r.y, via: r.via, how: r.via ? 'delegated' : 'direct' }); if (r.y) yes++; else no++ } else P.how.set(v, { y: null, via: null, how: 'none' })
    }
    P.yes = yes
    P.no = no
    return yes
  }

  function apply(P, t) {
    P.status = 'approved'
    P.at = t
    if (P.s === 'echar') {
      S.expelled.set(P.w, { at: t, p: P.id })
      P.remaining = [...S.members.keys()].filter((id) => !S.expelled.has(id))
    } else if (P.s === 'llave') P.remaining = [...S.members.keys()].filter((id) => !S.expelled.has(id))
    else if (TIMED.has(P.s)) S.sanctions.push({ kind: P.s, w: P.w, from: t, until: P.d ? t + P.d : Infinity, p: P.id })
    else if (P.s === 'levantar') for (const s of S.sanctions) if (s.kind === P.x && s.w === P.w && s.until > t) s.until = t
  }

  const settle = (t) => {
    for (const P of S.proposals.values()) if (P.status === 'open' && count(P) >= P.need) apply(P, t)
  }
  const expire = (t) => {
    for (const P of S.proposals.values()) if (P.status === 'open' && P.ts + C.TTL_MS < t) { count(P); P.status = 'expired' }
  }

  /** null si vale; si no, el motivo. La usa la derivación y también la interfaz para avisar antes de proponer. */
  function check(a, ts, f) {
    if (!isVoter(a, ts)) return 'no-voter'
    if (!SANCTIONS.has(f.s)) return 'bad'
    if (f.s !== 'llave') {
      if (!HEX64.test(f.w || '')) return 'bad'
      if (f.w === a) return 'self'
      if (S.expelled.has(f.w)) return 'expelled'
    }
    if (f.s === 'levantar') {
      if (!TIMED.has(f.x)) return 'bad'
      if (!S.sanctions.some((s) => s.kind === f.x && s.w === f.w && s.from <= ts && s.until > ts)) return 'nothing'
    }
    if (electorate(ts, f.w ?? null).length < C.MIN_ELECTORATE) return 'quorum'
    let open = 0
    for (const P of S.proposals.values()) {
      if (P.status !== 'open') continue
      if (P.s === f.s && (P.w ?? null) === (f.w ?? null) && (P.x ?? null) === (f.x ?? null)) return 'duplicate'
      if (P.a === a) open++
    }
    return open >= C.MAX_OPEN ? 'limit' : null
  }

  const epochEvents = []
  for (const ev of evs) {
    if (ev.k === 'gen' || ev.ts < gen.ts) continue
    expire(ev.ts)
    switch (ev.k) {
      case 'inv':
        if (isMember(ev.a) && !S.invites.has(ev.nonce)) S.invites.set(ev.nonce, { a: ev.a, ts: ev.ts, used: null })
        break
      case 'join': {
        const inv = S.invites.get(ev.nonce)
        if (inv && !inv.used && isMember(inv.a) && !S.members.has(ev.a) && !S.expelled.has(ev.a)) {
          inv.used = ev.a
          S.members.set(ev.a, { since: inv.ts, votingFrom: inv.ts + C.PROBATION_MS, via: 'inv', by: inv.a })
        }
        break
      }
      case 'aval':
        if (isMember(ev.a) && !S.members.has(ev.w) && !S.expelled.has(ev.w)) S.members.set(ev.w, { since: ev.ts, votingFrom: ev.ts + C.PROBATION_MS, via: 'aval', by: ev.a })
        break
      case 'dele':
        if (isVoter(ev.a, ev.ts)) {
          if (ev.w && ev.w !== ev.a && isMember(ev.w)) S.delegations.set(ev.a, { to: ev.w, ts: ev.ts })
          else if (!ev.w) S.delegations.delete(ev.a)
          settle(ev.ts)
        }
        break
      case 'prop': {
        const f = { s: ev.s, w: ev.w, d: ev.d, x: ev.x }
        if (check(ev.a, ev.ts, f)) break
        const E = electorate(ev.ts, ev.w ?? null)
        const P = { id: idOf(ev), a: ev.a, ts: ev.ts, s: ev.s, w: ev.w ?? null, d: ev.d || 0, x: ev.x ?? null, status: 'open', E, Eset: new Set(E), need: Math.floor(E.length / 2) + 1, votes: new Map(), yes: 0, no: 0, at: null, how: new Map() }
        P.votes.set(ev.a, { y: true, ts: ev.ts }) // quien propone vota a favor
        S.proposals.set(P.id, P)
        settle(ev.ts)
        break
      }
      case 'vote': {
        const P = S.proposals.get(ev.p)
        if (P && P.status === 'open' && P.Eset.has(ev.a) && !S.expelled.has(ev.a) && ev.ts >= P.ts) {
          P.votes.set(ev.a, { y: ev.y, ts: ev.ts })
          settle(ev.ts)
        }
        break
      }
      case 'epoch': epochEvents.push(ev); break
    }
  }
  expire(now)
  for (const P of S.proposals.values()) if (P.status === 'open') count(P)

  // Épocas de llave: una por cada decisión que la renueva, en orden; gana el candidato de menor huella (determinista)
  const covers = (box, remaining) => { const ids = new Set(box.map((b) => b[0])); return remaining.every((r) => ids.has(r)) }
  const decisions = [...S.proposals.values()].filter((P) => P.status === 'approved' && (P.s === 'echar' || P.s === 'llave')).sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1))
  let prevReady = true
  let notBefore = gen.ts
  decisions.forEach((P, i) => {
    const cands = epochEvents
      .filter((e) => e.p === P.id && P.remaining.includes(e.a) && e.ts >= P.at && covers(e.box, P.remaining))
      .map((e) => ({ id: idOf(e), a: e.a, ts: e.ts, box: e.box, h: sha(idOf(e)) }))
      .sort((x, y) => (x.h < y.h ? -1 : 1))
    const winner = cands[0] || null
    const ready = prevReady && !!winner
    S.epochs.push({ n: i + 1, p: P.id, s: P.s, w: P.w, at: P.at, remaining: P.remaining, winner, ready, notBefore })
    prevReady = ready
    if (winner) notBefore = Math.max(notBefore, winner.ts)
    else notBefore = Math.max(notBefore, P.at)
  })
  S.check = check // para la interfaz: ¿puedo proponer esto ahora?
  S.electorateAt = (t, target) => electorate(t, target ?? null)
  return S
}

// ───────────── Consultas ─────────────

const roleOf = (S, id, t = S.now) => {
  if (S.expelled.has(id)) return 'expulsado'
  const m = S.members.get(id)
  if (!m) return 'visitante'
  return m.votingFrom <= t ? 'votante' : 'prueba'
}

/** Sanción vigente (callar/silenciar) de `id` en el instante t: { until } o null. */
function sanctionOf(S, id, kind, t = S.now) {
  let best = null
  for (const s of S.sanctions) if (s.kind === kind && s.w === id && s.from <= t && s.until > t && (!best || s.until > best.until)) best = s
  return best ? { until: best.until === Infinity ? 0 : best.until, p: best.p } : null
}

/** ¿Se oculta este evento? (mensajes de quien está callado, y de quien ya ha sido expulsado) */
function hidden(S, ev) {
  if (!S.governed || ev.t !== 'msg') return false
  const x = S.expelled.get(ev.a)
  if (x && ev.ts >= x.at) return true
  return S.sanctions.some((s) => s.kind === 'callar' && s.w === ev.a && ev.ts >= s.from && ev.ts < s.until)
}

/** Turno de `id` para publicar la llave de la decisión `p`: 0 el primero. Reparte la tarea sin ponerse de acuerdo. */
function rank(remaining, p, id) {
  return [...remaining].sort((x, y) => { const a = sha(p + x); const b = sha(p + y); return a < b ? -1 : a > b ? 1 : 0 }).indexOf(id)
}

/** La primera época que aún no tiene llave publicada (la anterior ya está lista), o null. */
function pendingEpoch(S) {
  const e = S.epochs.find((x) => !x.ready)
  if (!e) return null
  const prev = S.epochs[e.n - 2]
  return !prev || prev.ready ? e : null
}

/** Cómo cuenta mi voto en una propuesta: directo, por mi representante o ninguno. */
const myVote = (P, me) => P.how.get(me) || { y: null, via: null, how: 'none' }

function proposalView(S, P, me) {
  const mine = P.E.includes(me) ? myVote(P, me) : null
  return {
    id: P.id, s: P.s, w: P.w, d: P.d, x: P.x, author: P.a, ts: P.ts, status: P.status, at: P.at,
    expires: P.ts + S.cfg.TTL_MS, need: P.need, total: P.E.length, yes: P.yes, no: P.no,
    canVote: P.status === 'open' && P.Eset.has(me) && !S.expelled.has(me), mine
  }
}

/** Todo lo que necesita la interfaz, en datos simples. */
function view(S, me, now = S.now) {
  const my = S.members.get(me)
  const props = [...S.proposals.values()].sort((a, b) => b.ts - a.ts).map((P) => proposalView(S, P, me))
  return {
    governed: S.governed,
    me: { role: roleOf(S, me, now), votingFrom: my ? my.votingFrom : null, delegate: S.delegations.get(me)?.to || null },
    members: [...S.members.entries()].map(([id, m]) => ({
      id, role: roleOf(S, id, now), via: m.via, by: m.by, votingFrom: m.votingFrom,
      muted: sanctionOf(S, id, 'callar', now), silenced: sanctionOf(S, id, 'silenciar', now), delegate: S.delegations.get(id)?.to || null
    })),
    expelled: [...S.expelled.entries()].map(([id, x]) => ({ id, at: x.at, p: x.p })),
    proposals: props,
    voters: [...S.members.keys()].filter((id) => isVoterAt(S, id, now)).length,
    epoch: S.epochs.filter((e) => e.ready).length
  }
}

const isVoterAt = (S, id, t) => S.members.has(id) && !S.expelled.has(id) && S.members.get(id).votingFrom <= t

/**
 * Lo que ha pasado desde `since` y le importa a `me` (para avisar al volver de una ausencia):
 *  decision  una propuesta aprobada (y cómo contó mi voto)
 *  expired   una propuesta que caducó sin aprobarse
 *  open      una propuesta abierta que nadie cuenta en mi nombre (o que cubre mi representante, y es nueva)
 *  rep       mi representante ya no puede representarme (lo expulsaron)
 */
function digest(S, me, since = 0) {
  const out = []
  for (const P of S.proposals.values()) {
    const v = proposalView(S, P, me)
    if (P.status === 'approved' && P.at > since) out.push({ k: 'decision', at: P.at, ...v })
    else if (P.status === 'expired' && P.ts + S.cfg.TTL_MS > since) out.push({ k: 'expired', at: P.ts + S.cfg.TTL_MS, ...v })
    else if (P.status === 'open' && v.canVote && (v.mine?.how === 'none' || (v.mine?.how === 'delegated' && P.ts > since))) out.push({ k: 'open', at: P.ts, ...v })
  }
  const d = S.delegations.get(me)
  const x = d && S.expelled.get(d.to)
  if (x && x.at > since) out.push({ k: 'rep', at: x.at, to: d.to })
  return out.sort((a, b) => a.at - b.at)
}

module.exports = { derive, cleanGov, roleOf, sanctionOf, hidden, rank, pendingEpoch, view, digest, proposalView, DEFAULTS, MAX_MEMBERS, SANCTIONS, TIMED, sha, idOf }
