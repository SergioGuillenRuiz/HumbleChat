'use strict'
// Gobierno de la sala: nadie manda, todo se decide votando.
//
// Todos los miembros tienen el mismo rango. Nadie puede echar, callar ni silenciar a nadie por su cuenta: hay que proponerlo y
// que lo apruebe MÁS DE LA MITAD de los miembros (sin contar al afectado). Tampoco entra nadie por su cuenta: quien llega con el
// código de la sala pide entrar y los miembros lo votan igual que cualquier otra cosa.
//
// Representante: cada miembro puede elegir a otro. Su representante vota por él SOLO mientras no está conectado: al votar, la
// aplicación del representante añade a su voto (campo `f`) a quienes lo eligieron y llevan un rato sin conexión. A quien está
// conectado nadie le vota: vota él. Un voto directo siempre gana al del representante.
//
// Todo son eventos firmados dentro del registro de la sala (t: 'gov'), y el estado se DERIVA de ellos con una función pura:
// mismos eventos, mismo resultado en todos los equipos, lleguen en el orden que lleguen. Este fichero no sabe nada de red ni
// de disco; el nodo (node.js) lo usa para aplicar las decisiones.
//
// Eventos (campo k):
//   gen   {ms}            constitución: los primeros miembros (la raíz de confianza; la primera que se ve queda fijada)
//   join  {name}          quien no es miembro pide entrar: abre una votación de admisión (la propuesta es este mismo evento; el nombre
//                         es lo único que los miembros saben de él: no se le manda nada de la sala hasta que lo admitan)
//   dele  {w|null}        elijo representante (o lo quito)
//   prop  {s,w,d,x}       propuesta: echar · callar · silenciar · levantar (callar|silenciar) · llave (renovarla) · norma (x = qué regla, d = 1 permitir / 0 prohibir)
//   vote  {p,y,f?}        voto a favor o en contra de la propuesta p; f = a quién más representa mi voto (están sin conexión)
//   epoch {p,box}         la llave nueva tras una decisión que la renueva, sellada para cada miembro que se queda
const crypto = require('crypto')
const { stripBidi } = require('./bidi')

const HEX64 = /^[0-9a-f]{64}$/
const EVENT_ID = /^[0-9a-f]{64}:\d{1,10}$/
const B64 = /^[A-Za-z0-9+/]+={0,2}$/

const H = 3600 * 1000
const DEFAULTS = {
  TTL_MS: 7 * 24 * H, // una propuesta (o una petición de entrada) sin aprobar caduca a los 7 días
  MIN_ELECTORATE: 2, // con menos miembros (sin contar al afectado) nadie puede sancionar a nadie (entrar no lo exige)
  MAX_OPEN: 3, // propuestas abiertas a la vez por persona (las peticiones de entrada no cuentan)
  DURATIONS: [10 * 60 * 1000, H, 24 * H, 7 * 24 * H, 0], // callar/silenciar: 10 min, 1 h, 1 día, 7 días o hasta que se levante (0)
  TURN_MS: 20 * 1000, // entre un turno y el siguiente para publicar la llave nueva
  GRACE_MS: 30 * 24 * H, // cuánto se sigue escuchando la llave anterior para entregar la nueva a quien estaba ausente
  SKEW_MS: H // un evento fechado más allá de «ahora + esto» se ignora (la fecha la pone su autor: sin tope, una sola fecha lejana caduca todas las votaciones)
}
const MAX_MEMBERS = 200
const MAX_PROXY = 100 // a cuántos puede representar un solo voto
const SANCTIONS = new Set(['echar', 'callar', 'silenciar', 'levantar', 'llave', 'norma'])
// Reglas de la sala (opcionales): todo está permitido hasta que los miembros votan prohibirlo (y se puede volver a permitir votando).
// Las cumplen las aplicaciones sin modificar; una modificada podría saltárselas (límite documentado en CLAUDE.md).
const POLICIES = ['adjuntos', 'envio', 'puertos', 'control', 'musica']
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
    case 'join': {
      const name = typeof e.name === 'string' ? stripBidi(e.name).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32) : ''
      if (name) out.name = name
      return out
    }
    case 'dele':
      if (e.w === undefined || e.w === null) { out.w = null; return out }
      if (typeof e.w !== 'string' || !HEX64.test(e.w)) return null
      out.w = e.w
      return out
    case 'prop': {
      if (!SANCTIONS.has(e.s)) return null
      out.s = e.s
      if (e.s === 'llave' || e.s === 'norma') out.w = null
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
      if (e.s === 'norma') {
        if (!POLICIES.includes(e.x) || (e.d !== 0 && e.d !== 1)) return null
        out.x = e.x
        out.d = e.d
      }
      return out
    }
    case 'vote':
      if (typeof e.p !== 'string' || !EVENT_ID.test(e.p) || typeof e.y !== 'boolean') return null
      out.p = e.p
      out.y = e.y
      if (e.f !== undefined) {
        if (!Array.isArray(e.f) || e.f.length > MAX_PROXY || !e.f.every((x) => typeof x === 'string' && HEX64.test(x))) return null
        if (e.f.length) out.f = uniqSorted(e.f)
      }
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

/** Copia con la fecha efectiva: por autor y en orden de `n`, nunca menor que la de su evento anterior. No toca los originales. */
function clampTs(list) {
  const by = new Map()
  for (const e of list) (by.get(e.a) || by.set(e.a, []).get(e.a)).push(e)
  const out = []
  for (const arr of by.values()) {
    arr.sort((x, y) => x.n - y.n)
    let top = -Infinity
    for (const e of arr) { top = Math.max(top, e.ts); out.push(e.ts === top ? e : { ...e, ts: top }) }
  }
  return out
}

// ───────────── Derivación del estado ─────────────

/**
 * Estado de gobierno a partir de TODOS los eventos conocidos (los que no son gov se ignoran).
 * @param {object[]} all eventos del registro
 * @param {object} [o]
 * @param {string|null} [o.pinnedGen] id del evento de constitución ya fijado por este equipo
 * @param {number} [o.now]
 * @param {object} [o.cfg] tiempos (pruebas)
 */
function derive(all, { pinnedGen = null, now = Date.now(), cfg = {} } = {}) {
  const C = { ...DEFAULTS, ...cfg }
  // La fecha de cada evento la escribe su autor, así que no se le da el mando: (1) lo fechado en el futuro lejano se ignora (otra
  // derivación, con otro «ahora», puede darlo por bueno) y (2) la fecha efectiva de un autor nunca va hacia atrás respecto a la de sus eventos anteriores.
  const evs = clampTs(all.filter((e) => e.t === 'gov' && e.ts <= now + C.SKEW_MS)).sort(cmp)
  let gen = null
  if (pinnedGen) gen = evs.find((e) => e.k === 'gen' && idOf(e) === pinnedGen) || null
  else gen = evs.find((e) => e.k === 'gen' && e.ms.includes(e.a)) || null

  const S = {
    governed: !!gen,
    genesis: gen ? { id: idOf(gen), ts: gen.ts, by: gen.a } : null,
    members: new Map(), // id -> { since, via, p }
    expelled: new Map(), // id -> { at, p }
    proposals: new Map(), // id -> propuesta
    sanctions: [], // callar / silenciar: { kind, w, from, until, p }
    policy: Object.fromEntries(POLICIES.map((k) => [k, true])), // reglas de la sala vigentes (true = permitido)
    policyLog: [], // cada cambio aprobado: { k, v, at, p }
    epochs: [],
    delegations: new Map(), // id -> { to, ts }
    now,
    cfg: C
  }
  if (!gen) return S
  for (const id of gen.ms) S.members.set(id, { since: gen.ts, via: 'gen', p: null })

  const isMember = (id) => S.members.has(id) && !S.expelled.has(id)
  const electorate = (target) => [...S.members.keys()].filter((id) => id !== target && !S.expelled.has(id)).sort()
  const admissionOf = (id) => { for (const P of S.proposals.values()) if (P.s === 'admitir' && P.w === id && P.status === 'open') return P; return null }

  /** Cuenta los votos: el directo de cada uno y, si no ha votado, el de su representante (si éste lo representó al votar). */
  function count(P) {
    let yes = 0
    let no = 0
    P.how = new Map()
    for (const v of P.E) {
      const d = P.votes.get(v)
      const x = d ? null : P.proxy.get(v)
      const r = d || x
      if (r) { P.how.set(v, { y: r.y, via: x ? x.by : null, how: x ? 'delegated' : 'direct' }); if (r.y) yes++; else no++ } else P.how.set(v, { y: null, via: null, how: 'none' })
    }
    P.yes = yes
    P.no = no
    return yes
  }

  function apply(P, t) {
    P.status = 'approved'
    P.at = t
    if (P.s === 'admitir') {
      if (!S.members.has(P.w) && !S.expelled.has(P.w)) S.members.set(P.w, { since: t, via: 'voto', p: P.id })
    } else if (P.s === 'echar') {
      S.expelled.set(P.w, { at: t, p: P.id })
      P.remaining = [...S.members.keys()].filter((id) => !S.expelled.has(id))
    } else if (P.s === 'norma') {
      S.policy[P.x] = P.d === 1
      S.policyLog.push({ k: P.x, v: P.d === 1, at: t, p: P.id })
    } else if (P.s === 'llave') P.remaining = [...S.members.keys()].filter((id) => !S.expelled.has(id))
    else if (TIMED.has(P.s)) S.sanctions.push({ kind: P.s, w: P.w, from: t, until: P.d ? t + P.d : Infinity, p: P.id })
    else if (P.s === 'levantar') for (const s of S.sanctions) if (s.kind === P.x && s.w === P.w && s.until > t) s.until = t
  }

  const settle = (t) => {
    for (const P of S.proposals.values()) if (P.status === 'open' && count(P) >= P.need) apply(P, t)
  }
  const expire = (t, only = null) => {
    for (const P of S.proposals.values()) if (P.status === 'open' && P.ts + C.TTL_MS < t && (!only || only(P))) { count(P); P.status = 'expired' }
  }

  /** null si vale; si no, el motivo. La usa la derivación y también la interfaz para avisar antes de proponer. */
  function check(a, ts, f) {
    if (!isMember(a)) return 'no-voter'
    if (!SANCTIONS.has(f.s)) return 'bad'
    if (f.s === 'norma') {
      if (!POLICIES.includes(f.x) || (f.d !== 0 && f.d !== 1)) return 'bad'
      if ((f.d === 1) === S.policy[f.x]) return 'same'
    } else if (f.s !== 'llave') {
      if (!HEX64.test(f.w || '')) return 'bad'
      if (f.w === a) return 'self'
      if (S.expelled.has(f.w)) return 'expelled'
    }
    if (f.s === 'levantar') {
      if (!TIMED.has(f.x)) return 'bad'
      if (!S.sanctions.some((s) => s.kind === f.x && s.w === f.w && s.from <= ts && s.until > ts)) return 'nothing'
    }
    if (f.s !== 'norma' && electorate(f.w ?? null).length < C.MIN_ELECTORATE) return 'quorum' // las reglas las puede votar incluso una sala de una persona
    let open = 0
    for (const P of S.proposals.values()) {
      if (P.status !== 'open' || P.s === 'admitir') continue
      if (P.s === f.s && (P.w ?? null) === (f.w ?? null) && (P.x ?? null) === (f.x ?? null) && (f.s !== 'norma' || P.d === f.d)) return 'duplicate'
      if (P.a === a) open++
    }
    return open >= C.MAX_OPEN ? 'limit' : null
  }

  const epochEvents = []
  for (const ev of evs) {
    if (ev.k === 'gen' || ev.ts < gen.ts) continue
    // Solo quien ya es miembro mueve el reloj de caducidad de todo: quien solo tiene la llave no puede adelantarlo. Quien pide entrar
    // únicamente puede dar por caducada SU petición anterior (para poder repetirla).
    if (isMember(ev.a)) expire(ev.ts)
    else if (ev.k === 'join') expire(ev.ts, (P) => P.s === 'admitir' && P.w === ev.a)
    switch (ev.k) {
      case 'join': { // petición de entrada: abre la votación de admisión (quien pide no vota ni cuenta como a favor)
        if (S.members.has(ev.a) || S.expelled.has(ev.a) || admissionOf(ev.a)) break
        const E = electorate(ev.a)
        const P = { id: idOf(ev), a: ev.a, ts: ev.ts, s: 'admitir', w: ev.a, d: 0, x: null, status: 'open', E, Eset: new Set(E), need: Math.floor(E.length / 2) + 1, votes: new Map(), proxy: new Map(), yes: 0, no: 0, at: null, how: new Map(), name: ev.name || null }
        S.proposals.set(P.id, P)
        settle(ev.ts)
        break
      }
      case 'dele': // el representante solo cuenta cuando vota (y solo por quien está ausente): elegirlo no cambia ningún recuento
        if (isMember(ev.a)) {
          if (ev.w && ev.w !== ev.a && isMember(ev.w)) S.delegations.set(ev.a, { to: ev.w, ts: ev.ts })
          else if (!ev.w) S.delegations.delete(ev.a)
        }
        break
      case 'prop': {
        const f = { s: ev.s, w: ev.w, d: ev.d, x: ev.x }
        if (check(ev.a, ev.ts, f)) break
        const E = electorate(ev.w ?? null)
        const P = { id: idOf(ev), a: ev.a, ts: ev.ts, s: ev.s, w: ev.w ?? null, d: ev.d || 0, x: ev.x ?? null, status: 'open', E, Eset: new Set(E), need: Math.floor(E.length / 2) + 1, votes: new Map(), proxy: new Map(), yes: 0, no: 0, at: null, how: new Map() }
        P.votes.set(ev.a, { y: true, ts: ev.ts }) // quien propone vota a favor
        S.proposals.set(P.id, P)
        settle(ev.ts)
        break
      }
      case 'vote': {
        const P = S.proposals.get(ev.p)
        if (P && P.status === 'open' && P.Eset.has(ev.a) && !S.expelled.has(ev.a) && ev.ts >= P.ts) {
          P.votes.set(ev.a, { y: ev.y, ts: ev.ts })
          // Poderes: lo que representa este voto sustituye a lo que representaba el anterior del mismo votante. Solo vale por quien lo
          // eligió representante, no ha votado él y es de la votación (que esté sin conexión lo comprueba la aplicación de quien vota).
          for (const [d, x] of P.proxy) if (x.by === ev.a) P.proxy.delete(d)
          for (const d of ev.f || []) {
            if (d !== ev.a && P.Eset.has(d) && !S.expelled.has(d) && !P.votes.has(d) && S.delegations.get(d)?.to === ev.a) P.proxy.set(d, { y: ev.y, by: ev.a, ts: ev.ts })
          }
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
  S.admissionOf = admissionOf // la petición de entrada abierta de `id`, o null
  S.electorateOf = (target) => electorate(target ?? null)
  return S
}

// ───────────── Consultas ─────────────

const roleOf = (S, id) => {
  if (S.expelled.has(id)) return 'expulsado'
  return S.members.has(id) ? 'miembro' : 'pendiente' // pendiente: tiene la llave de la sala pero aún no la han admitido
}

/** ¿Está permitido `key` en el instante t? Sin votaciones, o sin ningún cambio aprobado antes de t, sí. */
function policyAt(S, key, t = S.now) {
  let v = true
  for (const c of S.policyLog) if (c.k === key && c.at <= t) v = c.v
  return v
}

/** Sanción vigente (callar/silenciar) de `id` en el instante t: { until } o null. */
function sanctionOf(S, id, kind, t = S.now) {
  let best = null
  for (const s of S.sanctions) if (s.kind === kind && s.w === id && s.from <= t && s.until > t && (!best || s.until > best.until)) best = s
  return best ? { until: best.until === Infinity ? 0 : best.until, p: best.p } : null
}

/**
 * ¿Se oculta este evento? Mensajes de quien está callado, de quien ya ha sido expulsado y de quien NO es miembro (escritos después de que
 * la sala tuviera votaciones: quien aún espera entrar no escribe nada, y si una aplicación modificada lo firmase, nadie lo ve).
 */
function hidden(S, ev, effTs = null) {
  if (!S.governed || ev.t !== 'msg') return false
  // `effTs(ev)`: la fecha efectiva (nunca menor que la de lo anterior del autor); sin ella, la que firmó
  const ts = () => (effTs ? effTs(ev) : ev.ts)
  const x = S.expelled.get(ev.a)
  if (x && ts() >= x.at) return true
  if (ev.att && ev.att.length && !policyAt(S, 'adjuntos', ts())) return true // la sala votó no permitir adjuntos
  if (!x && !S.members.has(ev.a) && S.genesis && ts() >= S.genesis.ts) return true
  // Mientras la sanción siga vigente también se oculta lo fechado DESPUÉS de que termine: la fecha la pone el autor y, si no, le bastaría
  // fecharlo en el futuro para saltársela.
  return S.sanctions.some((s) => s.kind === 'callar' && s.w === ev.a && ts() >= s.from && (ts() < s.until || s.until > S.now))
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
    id: P.id, s: P.s, w: P.w, d: P.d, x: P.x, name: P.name || null, author: P.a, ts: P.ts, status: P.status, at: P.at,
    expires: P.ts + S.cfg.TTL_MS, need: P.need, total: P.E.length, yes: P.yes, no: P.no,
    canVote: P.status === 'open' && P.Eset.has(me) && !S.expelled.has(me), mine,
    covers: [...P.proxy.entries()].filter(([, x]) => x.by === me).map(([d]) => d).sort() // a quién más cuenta mi voto (están ausentes)
  }
}

/** Todo lo que necesita la interfaz, en datos simples. */
function view(S, me, now = S.now) {
  const props = [...S.proposals.values()].sort((a, b) => b.ts - a.ts).map((P) => proposalView(S, P, me))
  return {
    governed: S.governed,
    policy: { ...S.policy },
    me: {
      role: roleOf(S, me),
      delegate: S.delegations.get(me)?.to || null,
      represents: [...S.delegations.entries()].filter(([d, x]) => x.to === me && S.members.has(d) && !S.expelled.has(d)).map(([d]) => d).sort() // quienes me eligieron
    },
    members: [...S.members.entries()].filter(([id]) => !S.expelled.has(id)).map(([id, m]) => ({
      id, role: 'miembro', via: m.via,
      muted: sanctionOf(S, id, 'callar', now), silenced: sanctionOf(S, id, 'silenciar', now), delegate: S.delegations.get(id)?.to || null
    })),
    expelled: [...S.expelled.entries()].map(([id, x]) => ({ id, at: x.at, p: x.p })),
    proposals: props,
    voters: [...S.members.keys()].filter((id) => !S.expelled.has(id)).length,
    epoch: S.epochs.filter((e) => e.ready).length
  }
}

/**
 * Lo que ha pasado desde `since` y le importa a `me` (para avisar al volver de una ausencia):
 *  decision  una propuesta aprobada (y cómo contó mi voto)
 *  expired   una propuesta que caducó sin aprobarse
 *  open      una propuesta abierta que nadie cuenta en mi nombre (o que ya cubrió mi representante)
 *  rep       mi representante ya no puede representarme (lo expulsaron)
 */
function digest(S, me, since = 0) {
  const out = []
  for (const P of S.proposals.values()) {
    const v = proposalView(S, P, me)
    // `at` va después de los campos de la vista: `v.at` (cuándo se aprobó) es null en las abiertas y no debe pisarlo
    if (P.status === 'approved' && P.at > since) out.push({ ...v, k: 'decision', at: P.at })
    else if (P.status === 'expired' && P.ts + S.cfg.TTL_MS > since) out.push({ ...v, k: 'expired', at: P.ts + S.cfg.TTL_MS })
    else if (P.status === 'open' && v.canVote && (v.mine?.how === 'none' || (v.mine?.how === 'delegated' && P.ts > since))) out.push({ ...v, k: 'open', at: P.ts })
  }
  const d = S.delegations.get(me)
  const x = d && S.expelled.get(d.to)
  if (x && x.at > since) out.push({ k: 'rep', at: x.at, to: d.to })
  return out.sort((a, b) => a.at - b.at)
}

module.exports = { derive, cleanGov, roleOf, sanctionOf, policyAt, POLICIES, hidden, rank, pendingEpoch, view, digest, proposalView, DEFAULTS, MAX_MEMBERS, MAX_PROXY, SANCTIONS, TIMED, sha, idOf }
