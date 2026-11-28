'use strict'
// Gobierno de la sala: padrón, votaciones por mayoría absoluta, representantes, sanciones, épocas de llave y determinismo.
const test = require('node:test')
const assert = require('node:assert/strict')
const G = require('../src/core/gov')

const id = (c) => c.repeat(64)
const [A, B, C, D, E, F] = ['a', 'b', 'c', 'd', 'e', 'f'].map(id)
const T0 = 1_000_000_000_000
const MIN = 60 * 1000
const HR = 3600 * 1000
const NOW = T0 + 24 * HR // un día después del principio: las propuestas de los tests (de minutos) siguen abiertas, y la prueba de caducidad usa su propio «ahora»

// Constructor de eventos con numeración por autor
function log() {
  const n = new Map()
  const evs = []
  const add = (a, ts, f) => { const i = (n.get(a) || 0) + 1; n.set(a, i); const ev = { a, n: i, ts: T0 + ts, t: 'gov', sig: '0', ...f }; evs.push(ev); return `${a}:${i}` }
  return { evs, add, gen: (a, ts, ms) => add(a, ts, { k: 'gen', ms }), prop: (a, ts, s, w, d = 0, x) => add(a, ts, { k: 'prop', s, w, d, ...(x ? { x } : {}) }), vote: (a, ts, p, y = true) => add(a, ts, { k: 'vote', p, y }), dele: (a, ts, w) => add(a, ts, { k: 'dele', w }) }
}
const cfg0 = { PROBATION_MS: 0 }
const st = (l, o = {}) => G.derive(l.evs, { now: NOW, cfg: cfg0, ...o })

test('cleanGov: solo deja pasar lo bien formado y normaliza', () => {
  assert.deepEqual(G.cleanGov({ k: 'gen', ms: [B, A, A] }), { k: 'gen', ms: [A, B] })
  assert.equal(G.cleanGov({ k: 'gen', ms: [] }), null)
  assert.equal(G.cleanGov({ k: 'gen', ms: ['x'] }), null)
  assert.deepEqual(G.cleanGov({ k: 'inv', nonce: '0123456789abcdef' }), { k: 'inv', nonce: '0123456789abcdef' })
  assert.equal(G.cleanGov({ k: 'inv', nonce: 'corto' }), null)
  assert.deepEqual(G.cleanGov({ k: 'dele' }), { k: 'dele', w: null })
  assert.equal(G.cleanGov({ k: 'dele', w: 'no' }), null)
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'callar', w: A, d: 3600000 }), { k: 'prop', s: 'callar', w: A, d: 3600000 })
  assert.equal(G.cleanGov({ k: 'prop', s: 'callar', w: A, d: 12345 }), null, 'duración no permitida')
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'llave', w: A }), { k: 'prop', s: 'llave', w: null, d: 0 })
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'levantar', w: A, x: 'silenciar' }), { k: 'prop', s: 'levantar', w: A, d: 0, x: 'silenciar' })
  assert.equal(G.cleanGov({ k: 'prop', s: 'levantar', w: A, x: 'echar' }), null)
  assert.equal(G.cleanGov({ k: 'prop', s: 'echar' }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: 'mal', y: true }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: `${A}:3`, y: 'sí' }), null)
  const box = 'A'.repeat(60)
  assert.equal(G.cleanGov({ k: 'epoch', p: `${A}:3`, box: [[A, box], [A, box]] }), null, 'miembros repetidos')
  assert.equal(G.cleanGov({ k: 'epoch', p: `${A}:3`, box: [[A, 'x']] }), null)
  assert.equal(G.cleanGov({ k: 'epoch', p: `${A}:3`, box: [[B, box], [A, box]] }).box[0][0], A, 'ordenado')
  assert.equal(G.cleanGov({ k: 'raro' }), null)
})

test('sin constitución no hay gobierno, y solo vale la de quien aparece en su propia lista', () => {
  const l = log()
  l.prop(A, 5, 'echar', B)
  assert.equal(st(l).governed, false)
  const falsa = log()
  falsa.gen(F, 1, [A, B, C]) // F no está en su lista
  assert.equal(st(falsa).governed, false)
  const ok = log()
  ok.gen(A, 1, [A, B, C])
  const s = st(ok)
  assert.ok(s.governed)
  assert.deepEqual([...s.members.keys()].sort(), [A, B, C])
  assert.equal(G.roleOf(s, A), 'votante')
  assert.equal(G.roleOf(s, F), 'visitante')
})

test('la constitución se fija: una posterior, aunque diga ser anterior, no la sustituye; y la invitación lleva su huella', () => {
  const l = log()
  const g1 = l.gen(A, 10, [A, B, C])
  l.gen(F, 5, [F]) // intento de apropiársela con una fecha anterior
  assert.equal(st(l).genesis.by, F, 'sin fijar, gana la más antigua')
  assert.equal(st(l, { pinnedGen: g1 }).genesis.by, A, 'fijada la primera que se vio, no cambia')
  const huella = G.sha(g1).slice(0, 16)
  assert.equal(st(l, { anchor: huella }).genesis.by, A, 'la huella de la invitación apunta a la legítima')
  assert.equal(st(l, { anchor: '0'.repeat(16) }).governed, false)
})

test('altas: invitación de un miembro, de un solo uso, con prueba antes de poder votar; los visitantes no pueden nada', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  l.add(A, 10, { k: 'inv', nonce: '0123456789abcdef' })
  l.add(D, 20, { k: 'join', nonce: '0123456789abcdef' })
  l.add(E, 30, { k: 'join', nonce: '0123456789abcdef' }) // la misma invitación otra vez: no vale
  l.add(F, 40, { k: 'inv', nonce: 'ffffffffffffffff' }) // un visitante no puede invitar
  l.add(E, 50, { k: 'join', nonce: 'ffffffffffffffff' })
  const s = G.derive(l.evs, { now: T0 + 50 * MIN, cfg: { PROBATION_MS: 24 * HR } })
  assert.equal(G.roleOf(s, D), 'prueba', 'D entró pero aún no vota')
  assert.equal(G.roleOf(s, E), 'visitante')
  assert.equal(G.roleOf(s, F), 'visitante')
  assert.equal(s.members.get(D).by, A)
  assert.equal(G.roleOf(G.derive(l.evs, { now: T0 + 25 * HR, cfg: { PROBATION_MS: 24 * HR } }), D), 'votante', 'pasada la prueba vota')
  // aval de un miembro a un visitante
  l.add(B, 60, { k: 'aval', w: E })
  assert.equal(G.roleOf(G.derive(l.evs, { now: T0 + 70 * MIN, cfg: { PROBATION_MS: 24 * HR } }), E), 'prueba')
  // la invitación de un miembro expulsado ya no vale
  const m = log()
  m.gen(A, 0, [A, B, C, D])
  m.add(D, 5, { k: 'inv', nonce: '1111111111111111' })
  const p = m.prop(A, 10, 'echar', D)
  m.vote(B, 11, p)
  m.vote(C, 12, p)
  m.add(F, 20, { k: 'join', nonce: '1111111111111111' })
  assert.equal(G.roleOf(st(m), F), 'visitante')
})

test('más de la mitad de los votantes, sin contar al afectado: hace falta mayoría absoluta, no relativa', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  const p = l.prop(A, 10, 'callar', E, HR) // votantes sin E: A B C D → hacen falta 3
  const s1 = st(l)
  assert.deepEqual([s1.proposals.get(p).need, s1.proposals.get(p).yes, s1.proposals.get(p).status], [3, 1, 'open'])
  l.vote(B, 20, p)
  assert.equal(st(l).proposals.get(p).status, 'open', '2 de 4 no es más de la mitad')
  l.vote(C, 30, p)
  const s2 = st(l)
  assert.deepEqual([s2.proposals.get(p).status, s2.proposals.get(p).at], ['approved', T0 + 30])
  assert.equal(G.sanctionOf(s2, E, 'callar', T0 + 30 + MIN).until, T0 + 30 + HR)
  assert.equal(G.sanctionOf(s2, E, 'callar', T0 + 30 + 2 * HR), null, 'caduca')
  assert.equal(G.sanctionOf(s2, D, 'callar', T0 + 40), null)
})

test('los votos en contra y la abstención no suman; un voto cambiado vale; el afectado no vota', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  const p = l.prop(A, 10, 'silenciar', E, 0)
  l.vote(B, 20, p, false)
  l.vote(C, 30, p, false)
  l.vote(E, 35, p, false) // el afectado no está en el censo: no cuenta
  let s = st(l)
  assert.deepEqual([s.proposals.get(p).yes, s.proposals.get(p).no, s.proposals.get(p).status], [1, 2, 'open'])
  l.vote(B, 40, p, true)
  l.vote(C, 50, p, true)
  s = st(l)
  assert.equal(s.proposals.get(p).status, 'approved')
  assert.equal(G.sanctionOf(s, E, 'silenciar', T0 + 60).until, 0, 'hasta que se levante')
  // aprobada, es firme: cambiar el voto después no la deshace
  l.vote(B, 70, p, false)
  assert.equal(st(l).proposals.get(p).status, 'approved')
})

test('en una sala de dos nadie puede sancionar al otro; con tres hacen falta los dos restantes', () => {
  const dos = log()
  dos.gen(A, 0, [A, B])
  assert.equal(st(dos).check(A, T0 + 10, { s: 'echar', w: B }), 'quorum')
  const tres = log()
  tres.gen(A, 0, [A, B, C])
  const s0 = st(tres)
  assert.equal(s0.check(A, T0 + 10, { s: 'echar', w: C }), null)
  const p = tres.prop(A, 10, 'echar', C)
  assert.equal(st(tres).proposals.get(p).need, 2)
  assert.equal(st(tres).proposals.get(p).status, 'open', 'uno solo no basta')
  tres.vote(B, 20, p)
  assert.equal(st(tres).proposals.get(p).status, 'approved')
})

test('representantes: el voto va con él, uno directo gana, se puede cambiar y las cadenas y los ciclos no rompen nada', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E, F])
  l.dele(D, 1, B) // D → B
  l.dele(E, 2, D) // E → D → B (cadena)
  const p = l.prop(A, 10, 'callar', F, HR) // votantes: A B C D E → hacen falta 3
  assert.equal(st(l).proposals.get(p).yes, 1)
  l.vote(B, 20, p)
  let s = st(l)
  assert.equal(s.proposals.get(p).status, 'approved', 'A + B + D (por B) + E (por D, por B) = 4')
  assert.equal(s.proposals.get(p).at, T0 + 20)
  assert.deepEqual(G.proposalView(s, s.proposals.get(p), E).mine, { y: true, via: B, how: 'delegated' })
  assert.equal(G.proposalView(s, s.proposals.get(p), B).mine.how, 'direct')
  // un voto directo gana al del representante
  const l2 = log()
  l2.gen(A, 0, [A, B, C, D, E, F])
  l2.dele(D, 1, B)
  l2.dele(E, 1, B)
  const q = l2.prop(A, 10, 'callar', F, HR)
  l2.vote(D, 11, q, false)
  l2.vote(E, 12, q, false)
  l2.vote(B, 20, q)
  assert.deepEqual([st(l2).proposals.get(q).yes, st(l2).proposals.get(q).no, st(l2).proposals.get(q).status], [2, 2, 'open'])
  // cambiar de representante a mitad: lo que cuenta es el vigente en cada momento
  l2.dele(D, 30, C)
  l2.vote(C, 40, q)
  assert.equal(st(l2).proposals.get(q).yes, 3, 'A, B y C (D votó directo en contra y sigue en contra)')
  // ciclos: B ↔ C, nadie vota → abstención
  const l3 = log()
  l3.gen(A, 0, [A, B, C, D, E])
  l3.dele(B, 1, C)
  l3.dele(C, 1, B)
  const r = l3.prop(A, 10, 'echar', E)
  const v = G.proposalView(st(l3), st(l3).proposals.get(r), B)
  assert.deepEqual([v.yes, v.mine.how], [1, 'none'])
  // delegar en el afectado no cuenta (la cadena se corta); delegar en uno mismo ni se guarda
  const l4 = log()
  l4.gen(A, 0, [A, B, C, D])
  l4.dele(B, 1, D)
  l4.dele(C, 1, C)
  const w = l4.prop(A, 10, 'callar', D, HR)
  l4.vote(D, 11, w) // el afectado no vota
  assert.equal(st(l4).proposals.get(w).yes, 1)
  assert.equal(st(l4).delegations.has(C), false)
  // quitar al representante devuelve el voto a su dueño
  l4.dele(B, 12, null)
  l4.vote(B, 13, w)
  assert.equal(st(l4).proposals.get(w).status, 'approved')
})

test('un representante expulsado ya no representa', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  l.dele(E, 1, D)
  const x = l.prop(A, 5, 'echar', D) // votantes: A B C E → hacen falta 3
  l.vote(B, 6, x)
  l.vote(C, 7, x)
  assert.equal(st(l).proposals.get(x).status, 'approved')
  const y = l.prop(A, 20, 'callar', C, HR) // votantes sin C: A B E → hacen falta 2
  l.vote(D, 21, y) // expulsado: no puede votar
  const s = st(l)
  assert.equal(s.proposals.get(y).yes, 1, 'el voto de E no pasa por un expulsado')
  assert.equal(G.digest(s, E, T0).some((i) => i.k === 'rep'), true)
})

test('las propuestas caducan a los 7 días y hay límites contra el abuso', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'callar', D, HR)
  const pasado = G.derive(l.evs, { now: T0 + 8 * 24 * HR, cfg: cfg0 })
  assert.equal(pasado.proposals.get(p).status, 'expired')
  // un voto tardío ya no puede aprobarla
  l.vote(B, 8 * 24 * HR, p)
  assert.equal(G.derive(l.evs, { now: T0 + 9 * 24 * HR, cfg: cfg0 }).proposals.get(p).status, 'expired')
  // no se duplican, no se propone contra uno mismo ni contra un expulsado ni más de 3 abiertas
  const m = log()
  m.gen(A, 0, [A, B, C, D, E, F])
  m.prop(A, 10, 'callar', F, HR)
  m.prop(A, 11, 'callar', F, HR) // repetida: no vale
  m.prop(A, 12, 'silenciar', F, HR)
  m.prop(A, 13, 'echar', F)
  m.prop(A, 14, 'echar', E) // cuarta abierta de A: no vale
  const s = st(m)
  assert.deepEqual([...s.proposals.values()].map((P) => P.s + P.w.slice(0, 1)), ['callarf', 'silenciarf', 'echarf'])
  assert.equal(s.check(A, T0 + 20, { s: 'echar', w: A }), 'self')
  assert.equal(s.check(B, T0 + 20, { s: 'callar', w: F, d: HR }), 'duplicate')
  assert.equal(s.check(F, T0 + 20, { s: 'levantar', w: A, x: 'callar' }), 'nothing')
})

test('levantar una sanción necesita otra votación y solo vale si hay algo que levantar', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'silenciar', D, 0)
  l.vote(B, 11, p)
  assert.ok(G.sanctionOf(st(l), D, 'silenciar', T0 + 20))
  const q = l.prop(A, 30, 'levantar', D, 0, 'silenciar')
  l.vote(C, 31, q)
  const s = st(l)
  assert.equal(s.proposals.get(q).status, 'approved')
  assert.equal(G.sanctionOf(s, D, 'silenciar', T0 + 40), null)
  assert.ok(G.sanctionOf(s, D, 'silenciar', T0 + 20), 'antes de levantarla seguía vigente')
})

test('callar oculta los mensajes de la ventana y nada más; el expulsado queda oculto desde que lo echan', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 100, 'callar', D, HR)
  l.vote(B, 110, p)
  const s = st(l)
  const msg = (ts) => ({ t: 'msg', a: D, ts: T0 + ts, n: 1, ch: 'general', text: 'hola' })
  assert.equal(G.hidden(s, msg(50)), false, 'antes de la sanción')
  assert.equal(G.hidden(s, msg(200)), true, 'durante')
  assert.equal(G.hidden(s, msg(2 * HR)), false, 'después')
  assert.equal(G.hidden(s, { ...msg(200), a: C }), false, 'otra persona')
  assert.equal(G.hidden(s, { ...msg(200), t: 'react' }), false)
  const e = log()
  e.gen(A, 0, [A, B, C, D])
  const q = e.prop(A, 100, 'echar', D)
  e.vote(B, 110, q)
  e.vote(C, 111, q)
  const s2 = st(e)
  assert.equal(G.hidden(s2, msg(50)), false)
  assert.equal(G.hidden(s2, msg(HR)), true)
  assert.equal(G.roleOf(s2, D), 'expulsado')
})

test('quien está en prueba no puede proponer ni votar; un visitante tampoco', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  l.add(A, 1, { k: 'inv', nonce: '0123456789abcdef' })
  l.add(D, 2, { k: 'join', nonce: '0123456789abcdef' })
  l.prop(D, 3 * MIN, 'callar', C, HR) // D en prueba
  l.prop(F, 4 * MIN, 'callar', C, HR) // F visitante
  const s = G.derive(l.evs, { now: T0 + 5 * MIN, cfg: { PROBATION_MS: 24 * HR } })
  assert.equal(s.proposals.size, 0)
  const p = l.prop(A, 6 * MIN, 'callar', C, HR) // votantes sin C: A B → 2
  l.vote(D, 7 * MIN, p)
  assert.equal(G.derive(l.evs, { now: T0 + 8 * MIN, cfg: { PROBATION_MS: 24 * HR } }).proposals.get(p).yes, 1, 'el voto de D no cuenta')
  // con la prueba superada sí
  assert.equal(G.derive(l.evs, { now: T0 + 30 * HR, cfg: { PROBATION_MS: 24 * HR } }).check(D, T0 + 30 * HR, { s: 'callar', w: B, d: HR }), null)
})

test('épocas de llave: una por decisión que la renueva, con candidato ganador determinista y válido', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'echar', D)
  l.vote(B, 11, p)
  l.vote(C, 12, p)
  const box = 'Z'.repeat(60)
  const full = [[A, box], [B, box], [C, box]]
  const s0 = st(l)
  assert.deepEqual([s0.epochs.length, s0.epochs[0].ready, s0.epochs[0].remaining], [1, false, [A, B, C]])
  assert.equal(G.pendingEpoch(s0).p, p)
  // candidatos: uno del expulsado (inválido), uno incompleto (inválido), dos válidos
  l.add(D, 20, { k: 'epoch', p, box: [...full, [D, box]] })
  l.add(A, 21, { k: 'epoch', p, box: [[A, box], [B, box]] })
  const e1 = l.add(B, 22, { k: 'epoch', p, box: full })
  const e2 = l.add(C, 23, { k: 'epoch', p, box: full })
  const s1 = st(l)
  assert.equal(s1.epochs[0].ready, true)
  const quien = G.sha(e1) < G.sha(e2) ? e1 : e2
  assert.equal(s1.epochs[0].winner.id, quien, 'gana la huella menor, igual en todos los equipos')
  assert.equal(G.pendingEpoch(s1), null)
  // «renovar la llave» sin expulsar a nadie
  const q = l.prop(A, 40, 'llave', null)
  l.vote(B, 41, q)
  const s2 = st(l)
  assert.deepEqual([s2.epochs.length, s2.epochs[1].ready, s2.epochs[1].remaining], [2, false, [A, B, C]])
  assert.equal(G.pendingEpoch(s2).n, 2)
  // los turnos para publicar: un orden fijo que no depende de quién lo calcule
  const ranks = [A, B, C].map((m) => G.rank([A, B, C], q, m)).sort()
  assert.deepEqual(ranks, [0, 1, 2])
  assert.equal(G.rank([C, B, A], q, A), G.rank([A, B, C], q, A))
})

test('una segunda decisión no está lista hasta que lo esté la primera', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  const p = l.prop(A, 10, 'llave', null)
  l.vote(B, 11, p)
  l.vote(C, 12, p)
  const q = l.prop(A, 20, 'llave', null)
  l.vote(B, 21, q)
  l.vote(C, 22, q)
  const box = 'Z'.repeat(60)
  l.add(B, 30, { k: 'epoch', p: q, box: [A, B, C, D, E].map((m) => [m, box]) })
  const s = st(l)
  assert.deepEqual(s.epochs.map((e) => e.ready), [false, false], 'la segunda tiene candidato pero la primera no')
  assert.equal(G.pendingEpoch(s).p, p)
  l.add(C, 31, { k: 'epoch', p, box: [A, B, C, D, E].map((m) => [m, box]) })
  assert.deepEqual(st(l).epochs.map((e) => e.ready), [true, true])
})

test('determinismo: el mismo registro en cualquier orden de llegada da exactamente el mismo estado', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  l.add(A, 1, { k: 'inv', nonce: '0123456789abcdef' })
  l.add(F, 2, { k: 'join', nonce: '0123456789abcdef' })
  l.dele(E, 3, D)
  const p = l.prop(A, 10, 'callar', C, HR)
  l.vote(B, 12, p)
  l.vote(D, 11, p, false)
  l.dele(D, 14, B)
  const q = l.prop(B, 20, 'echar', E)
  l.vote(C, 21, q)
  l.vote(D, 22, q)
  const box = 'Z'.repeat(60)
  l.add(A, 40, { k: 'epoch', p: q, box: [A, B, C, D, F].map((m) => [m, box]) })
  const norm = (s) => JSON.stringify({ g: s.genesis, m: [...s.members], x: [...s.expelled], p: [...s.proposals].map(([k, P]) => [k, P.status, P.at, P.yes, P.no, P.need, [...P.how]]), s: s.sanctions, e: s.epochs, d: [...s.delegations] })
  const ref = norm(G.derive(l.evs, { now: NOW, cfg: { PROBATION_MS: 0 } }))
  for (let i = 0; i < 100; i++) {
    const mezcla = l.evs.slice().sort(() => Math.random() - 0.5)
    assert.equal(norm(G.derive(mezcla, { now: NOW, cfg: { PROBATION_MS: 0 } })), ref)
  }
})

test('resumen para quien vuelve: lo decidido, cómo contó su voto, lo pendiente y lo caducado', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  l.dele(E, 1, B)
  const p = l.prop(A, 100, 'callar', D, HR)
  l.vote(B, 110, p)
  l.vote(C, 111, p)
  const q = l.prop(A, 200, 'echar', C) // abierta: el voto de E iría con B, que aún no ha votado
  const r = l.prop(B, 300, 'callar', C, HR) // C ya tiene una abierta de echar; esta es otra
  const s = st(l)
  const d = G.digest(s, E, T0 + 50)
  const dec = d.find((i) => i.k === 'decision')
  assert.deepEqual([dec.id, dec.s, dec.w, dec.mine.how, dec.mine.via, dec.mine.y], [p, 'callar', D, 'delegated', B, true], 'su voto contó a favor por medio de su representante')
  assert.ok(d.some((i) => i.k === 'open' && i.id === q), 'la abierta aparece: su representante B aún no ha votado, así que nadie cuenta su voto')
  assert.equal(G.digest(s, E, T0 + 150).some((i) => i.k === 'decision'), false, 'lo anterior a la última visita no se repite')
  assert.ok(r)
  const tarde = G.derive(l.evs, { now: T0 + 9 * 24 * HR, cfg: cfg0 })
  assert.ok(G.digest(tarde, E, T0 + 150).some((i) => i.k === 'expired'))
})

test('view: lo que necesita la interfaz', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  l.dele(B, 1, C)
  const p = l.prop(A, 10, 'callar', D, HR)
  const v = G.view(st(l), B, T0 + 20)
  assert.deepEqual([v.governed, v.me.role, v.me.delegate, v.voters, v.proposals.length], [true, 'votante', C, 4, 1])
  assert.deepEqual([v.proposals[0].id, v.proposals[0].need, v.proposals[0].total, v.proposals[0].canVote], [p, 2, 3, true])
  assert.equal(G.view(st(l), F, T0 + 20).me.role, 'visitante')
  assert.equal(G.view(G.derive([], { now: NOW }), A).governed, false)
})
