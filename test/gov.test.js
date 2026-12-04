'use strict'
// Gobierno de la sala: miembros, entrar por votación, mayoría absoluta, representantes (solo por quien está ausente),
// sanciones, épocas de llave y determinismo.
const test = require('node:test')
const assert = require('node:assert/strict')
const G = require('../src/core/gov')

const id = (c) => c.repeat(64)
const [A, B, C, D, E, F, H, I] = ['a', 'b', 'c', 'd', 'e', 'f', '1', '2'].map(id)
const T0 = 1_000_000_000_000
const MIN = 60 * 1000
const HR = 3600 * 1000
const NOW = T0 + 24 * HR // un día después del principio: las propuestas de los tests (de minutos) siguen abiertas

// Constructor de eventos con numeración por autor
function log() {
  const n = new Map()
  const evs = []
  const add = (a, ts, f) => { const i = (n.get(a) || 0) + 1; n.set(a, i); const ev = { a, n: i, ts: T0 + ts, t: 'gov', sig: '0', ...f }; evs.push(ev); return `${a}:${i}` }
  return {
    evs, add,
    gen: (a, ts, ms) => add(a, ts, { k: 'gen', ms }),
    join: (a, ts) => add(a, ts, { k: 'join' }),
    prop: (a, ts, s, w, d = 0, x) => add(a, ts, { k: 'prop', s, w, d, ...(x ? { x } : {}) }),
    vote: (a, ts, p, y = true, f) => add(a, ts, { k: 'vote', p, y, ...(f ? { f } : {}) }),
    dele: (a, ts, w) => add(a, ts, { k: 'dele', w })
  }
}
const st = (l, o = {}) => G.derive(l.evs, { now: NOW, ...o })

test('cleanGov: solo deja pasar lo bien formado y normaliza', () => {
  assert.deepEqual(G.cleanGov({ k: 'gen', ms: [B, A, A] }), { k: 'gen', ms: [A, B] })
  assert.equal(G.cleanGov({ k: 'gen', ms: [] }), null)
  assert.equal(G.cleanGov({ k: 'gen', ms: ['x'] }), null)
  assert.deepEqual(G.cleanGov({ k: 'join', nonce: 'ignorado' }), { k: 'join' }, 'pedir entrar no lleva invitación: ya no las hay')
  assert.deepEqual(G.cleanGov({ k: 'join', name: '  Ana\n López  ' }), { k: 'join', name: 'Ana López' }, 'lleva su nombre, limpio')
  assert.equal(G.cleanGov({ k: 'join', name: 'x'.repeat(100) }).name.length, 32)
  assert.equal(G.cleanGov({ k: 'inv', nonce: '0123456789abcdef' }), null, 'las invitaciones ya no existen')
  assert.equal(G.cleanGov({ k: 'aval', w: A }), null, 'ni las altas de un miembro')
  assert.deepEqual(G.cleanGov({ k: 'dele' }), { k: 'dele', w: null })
  assert.equal(G.cleanGov({ k: 'dele', w: 'no' }), null)
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'callar', w: A, d: 3600000 }), { k: 'prop', s: 'callar', w: A, d: 3600000 })
  assert.equal(G.cleanGov({ k: 'prop', s: 'callar', w: A, d: 12345 }), null, 'duración no permitida')
  assert.equal(G.cleanGov({ k: 'prop', s: 'admitir', w: A }), null, 'admitir no se propone: lo abre quien pide entrar')
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'llave', w: A }), { k: 'prop', s: 'llave', w: null, d: 0 })
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'levantar', w: A, x: 'silenciar' }), { k: 'prop', s: 'levantar', w: A, d: 0, x: 'silenciar' })
  assert.equal(G.cleanGov({ k: 'prop', s: 'levantar', w: A, x: 'echar' }), null)
  assert.equal(G.cleanGov({ k: 'prop', s: 'echar' }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: 'mal', y: true }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: `${A}:3`, y: 'sí' }), null)
  assert.deepEqual(G.cleanGov({ k: 'vote', p: `${A}:3`, y: true }), { k: 'vote', p: `${A}:3`, y: true })
  assert.deepEqual(G.cleanGov({ k: 'vote', p: `${A}:3`, y: false, f: [C, B, B] }), { k: 'vote', p: `${A}:3`, y: false, f: [B, C] }, 'a quién más representa: sin repetidos y ordenado')
  assert.deepEqual(G.cleanGov({ k: 'vote', p: `${A}:3`, y: true, f: [] }), { k: 'vote', p: `${A}:3`, y: true }, 'una lista vacía no se guarda')
  assert.equal(G.cleanGov({ k: 'vote', p: `${A}:3`, y: true, f: ['x'] }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: `${A}:3`, y: true, f: 'no' }), null)
  assert.equal(G.cleanGov({ k: 'vote', p: `${A}:3`, y: true, f: Array.from({ length: G.MAX_PROXY + 1 }, (_, i) => String(i).padStart(64, '0')) }), null)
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
  assert.equal(G.roleOf(s, A), 'miembro')
  assert.equal(G.roleOf(s, F), 'pendiente', 'quien tiene la llave pero no ha sido admitido')
})

test('la constitución se fija: una posterior, aunque diga ser anterior, no la sustituye', () => {
  const l = log()
  const g1 = l.gen(A, 10, [A, B, C])
  l.gen(F, 5, [F]) // intento de apropiársela con una fecha anterior
  assert.equal(st(l).genesis.by, F, 'sin fijar, gana la más antigua')
  assert.equal(st(l, { pinnedGen: g1 }).genesis.by, A, 'fijada la primera que se vio, no cambia')
})

test('entrar se vota: pedirlo abre una votación de admisión que no cuenta a favor y necesita más de la mitad de los miembros', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const j = l.add(E, 10, { k: 'join', name: 'Eva' })
  let s = st(l)
  const P = s.proposals.get(j)
  assert.equal(G.proposalView(s, P, A).name, 'Eva', 'los miembros ven el nombre que trae la petición')
  assert.deepEqual([P.s, P.w, P.a, P.need, P.E.length, P.yes, P.status], ['admitir', E, E, 3, 4, 0, 'open'], 'el que pide entrar no vota a su favor')
  assert.equal(G.roleOf(s, E), 'pendiente')
  assert.equal(s.admissionOf(E).id, j)
  l.vote(A, 20, j)
  l.vote(B, 21, j)
  assert.equal(st(l).proposals.get(j).status, 'open', '2 de 4 no es más de la mitad')
  l.vote(E, 22, j) // quien pide entrar no vota su propia admisión
  assert.equal(st(l).proposals.get(j).yes, 2)
  l.vote(C, 30, j)
  s = st(l)
  assert.deepEqual([s.proposals.get(j).status, s.proposals.get(j).at], ['approved', T0 + 30])
  assert.equal(G.roleOf(s, E), 'miembro')
  assert.equal(s.members.get(E).via, 'voto')
  assert.equal(s.admissionOf(E), null)
  // desde ese momento es uno más: puede proponer y votar sin prueba ni espera
  assert.equal(s.check(E, T0 + 31, { s: 'callar', w: D, d: HR }), null)
  const p = l.prop(E, 40, 'callar', D, HR)
  assert.equal(st(l).proposals.get(p).need, 3, 'ya cuenta en el censo: A B C E → 3')
})

test('entrar no exige un mínimo de miembros (si no, un grupo no podría crecer), pero sin ser miembro no se propone ni se vota', () => {
  const l = log()
  l.gen(A, 0, [A])
  const j = l.join(B, 10)
  assert.equal(st(l).proposals.get(j).need, 1)
  assert.equal(st(l).proposals.get(j).status, 'open', 'ni el propio miembro cuenta solo: tiene que votar')
  l.vote(A, 20, j)
  assert.equal(G.roleOf(st(l), B), 'miembro')
  // el pendiente no abre ni vota otras cosas
  const m = log()
  m.gen(A, 0, [A, B, C, D])
  m.join(F, 5)
  const p = m.prop(A, 10, 'callar', D, HR)
  m.prop(F, 11, 'callar', C, HR)
  m.vote(F, 12, p)
  const s = st(m)
  assert.equal(s.proposals.size, 2, 'la admisión de F y la de A contra D; la que F intenta contra C no vale')
  assert.equal(s.proposals.get(p).yes, 1, 'el voto de F no cuenta')
  assert.equal(s.check(F, T0 + 20, { s: 'echar', w: C }), 'no-voter')
})

test('entrar: una sola petición abierta, no vale para miembros ni expulsados, caduca a los 7 días y puede repetirse', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const j = l.join(E, 10)
  l.join(E, 11) // repetida mientras está abierta: no abre otra
  assert.equal([...st(l).proposals.values()].filter((P) => P.s === 'admitir').length, 1)
  l.join(A, 12) // un miembro no pide entrar
  assert.equal(st(l).proposals.size, 1)
  // caduca sin aprobarse
  assert.equal(G.derive(l.evs, { now: T0 + 8 * 24 * HR }).proposals.get(j).status, 'expired')
  assert.equal(G.roleOf(G.derive(l.evs, { now: T0 + 8 * 24 * HR }), E), 'pendiente')
  // y puede volver a pedirlo (otra votación)
  const j2 = l.join(E, 9 * 24 * HR)
  const s = G.derive(l.evs, { now: T0 + 9 * 24 * HR + MIN })
  assert.equal(s.proposals.get(j2).status, 'open')
  assert.equal(s.proposals.get(j).status, 'expired')
  // un expulsado no vuelve a entrar
  const x = log()
  x.gen(A, 0, [A, B, C, D])
  const p = x.prop(A, 10, 'echar', D)
  x.vote(B, 11, p)
  assert.equal(G.roleOf(st(x), D), 'expulsado')
  x.join(D, 20)
  assert.equal([...st(x).proposals.values()].filter((P) => P.s === 'admitir').length, 0)
  assert.equal(G.roleOf(st(x), D), 'expulsado')
})

test('más de la mitad de los miembros, sin contar al afectado: hace falta mayoría absoluta, no relativa', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  const p = l.prop(A, 10, 'callar', E, HR) // miembros sin E: A B C D → hacen falta 3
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

test('representante: su voto cuenta también por quienes lo eligieron y no han votado, si lo declara al votar; elegirlo no cuenta nada por sí solo', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E, F])
  l.dele(D, 1, B)
  l.dele(E, 2, B)
  const p = l.prop(A, 10, 'callar', F, HR) // miembros sin F: A B C D E → hacen falta 3
  assert.equal(st(l).proposals.get(p).yes, 1, 'elegir representante no suma nada')
  l.vote(B, 20, p) // B vota sin declarar a nadie (D y E estaban conectados): solo cuenta B
  let s = st(l)
  assert.deepEqual([s.proposals.get(p).yes, s.proposals.get(p).status], [2, 'open'])
  l.vote(B, 21, p, true, [D]) // D se ha ausentado: ahora el voto de B también es por D
  s = st(l)
  assert.deepEqual([s.proposals.get(p).status, s.proposals.get(p).at], ['approved', T0 + 21], 'A + B + D (por B) = 3')
  const v = G.proposalView(s, s.proposals.get(p), D)
  assert.deepEqual(v.mine, { y: true, via: B, how: 'delegated' })
  assert.equal(G.proposalView(s, s.proposals.get(p), E).mine.how, 'none', 'E no estaba declarado: nadie vota por él')
  assert.equal(G.proposalView(s, s.proposals.get(p), B).mine.how, 'direct')
  assert.deepEqual(G.proposalView(s, s.proposals.get(p), B).covers, [D], 'B ve a quién más cuenta su voto')
})

test('representante: un voto directo gana al del representante, antes o después; y solo vale por quien lo eligió', () => {
  // B declara a todos los que lo eligieron: su voto cuenta por los cuatro
  const l = log()
  l.gen(A, 0, [A, B, C, D, E, F, H, I])
  l.dele(D, 1, B)
  l.dele(E, 1, B)
  const p = l.prop(A, 10, 'callar', I, HR) // miembros sin I: A B C D E F H → hacen falta 4
  l.vote(B, 20, p, true, [D, E])
  assert.equal(st(l).proposals.get(p).yes, 4, 'A, B, D y E')
  assert.equal(st(l).proposals.get(p).status, 'approved')
  const m = log()
  m.gen(A, 0, [A, B, C, D, E, F, H, I])
  m.dele(D, 1, B)
  m.dele(E, 1, B)
  const q = m.prop(A, 10, 'callar', I, HR)
  m.vote(B, 20, q, true, [D]) // A, B y D (por B) = 3: falta una
  assert.equal(st(m).proposals.get(q).yes, 3)
  m.vote(D, 25, q, false) // D vuelve y vota él: su voto directo sustituye al de su representante
  let s = st(m)
  assert.deepEqual([s.proposals.get(q).yes, s.proposals.get(q).no], [2, 1])
  assert.equal(G.proposalView(s, s.proposals.get(q), D).mine.how, 'direct')
  // D ya había votado directo ANTES de que B lo declarase: B no puede votar por él
  const n = log()
  n.gen(A, 0, [A, B, C, D, E, F, H, I])
  n.dele(D, 1, B)
  const r = n.prop(A, 10, 'callar', I, HR)
  n.vote(D, 11, r, false)
  n.vote(B, 20, r, true, [D])
  s = st(n)
  assert.deepEqual([s.proposals.get(r).yes, s.proposals.get(r).no], [2, 1])
  // quien no eligió a B no puede ser declarado por B; tampoco cadenas (D → B → C: C no puede votar por D)
  const o = log()
  o.gen(A, 0, [A, B, C, D, E, F, H, I])
  o.dele(D, 1, B)
  o.dele(B, 2, C)
  o.dele(F, 3, C)
  const t = o.prop(A, 10, 'callar', I, HR)
  o.vote(C, 20, t, true, [B, D, E, F, I, C]) // B y F lo eligieron a él; D eligió a B (no vale); E a nadie; I es el afectado; C es él mismo
  s = st(o)
  assert.deepEqual([...s.proposals.get(t).proxy.keys()].sort(), [B, F].sort())
  assert.equal(s.proposals.get(t).yes, 4, 'A (propone), C, y por poderes B y F')
})

test('representante: cambiar de voto reemplaza lo que representaba; delegar en un no miembro o en uno mismo no se guarda; quitarlo devuelve el voto', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E, F, H, I])
  l.dele(D, 1, B)
  l.dele(E, 1, F) // F no es el que vota: irrelevante
  l.dele(C, 2, C) // a uno mismo: no se guarda
  l.dele(C, 3, id('9')) // a un no miembro: no se guarda
  assert.equal(st(l).delegations.has(C), false)
  l.add(id('9'), 4, { k: 'dele', w: A }) // un no miembro no puede elegir representante
  assert.equal(st(l).delegations.has(id('9')), false)
  const p = l.prop(A, 10, 'callar', I, HR)
  l.vote(B, 20, p, true, [D])
  assert.equal(st(l).proposals.get(p).yes, 3)
  l.vote(B, 30, p, false) // B cambia de voto sin declarar a nadie: D ya no cuenta con él (y si es en contra, resta)
  const s = st(l)
  assert.deepEqual([s.proposals.get(p).yes, s.proposals.get(p).no], [1, 1])
  assert.equal(G.proposalView(s, s.proposals.get(p), D).mine.how, 'none')
  // quitar al representante: el voto vuelve a su dueño
  l.dele(D, 31, null)
  assert.equal(st(l).delegations.has(D), false)
  // lo ya contado por un representante antes de quitarlo no se rehace (se votó cuando estaba ausente)
  const m = log()
  m.gen(A, 0, [A, B, C, D, E, F, H, I])
  m.dele(D, 1, B)
  const q = m.prop(A, 10, 'callar', I, HR)
  m.vote(B, 20, q, true, [D])
  m.dele(D, 21, null)
  assert.equal(st(m).proposals.get(q).yes, 3)
})

test('un representante expulsado ya no vota por nadie', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  l.dele(E, 1, D)
  const x = l.prop(A, 5, 'echar', D) // miembros sin D: A B C E → hacen falta 3
  l.vote(B, 6, x)
  l.vote(C, 7, x)
  assert.equal(st(l).proposals.get(x).status, 'approved')
  const y = l.prop(A, 20, 'callar', C, HR) // miembros sin C: A B E → hacen falta 2
  l.vote(D, 21, y, true, [E]) // expulsado: no puede votar, ni por E
  const s = st(l)
  assert.equal(s.proposals.get(y).yes, 1)
  assert.equal(G.digest(s, E, T0).some((i) => i.k === 'rep'), true, 'E se entera de que su representante ya no está')
})

test('las propuestas caducan a los 7 días y hay límites contra el abuso', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'callar', D, HR)
  const pasado = G.derive(l.evs, { now: T0 + 8 * 24 * HR })
  assert.equal(pasado.proposals.get(p).status, 'expired')
  // un voto tardío ya no puede aprobarla
  l.vote(B, 8 * 24 * HR, p)
  assert.equal(G.derive(l.evs, { now: T0 + 9 * 24 * HR }).proposals.get(p).status, 'expired')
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
  // las peticiones de entrada no gastan las tres abiertas de nadie
  m.join(H, 30)
  m.join(I, 31)
  assert.equal(st(m).check(B, T0 + 40, { s: 'callar', w: E, d: HR }), null)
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
  // quien no es miembro no escribe nada en la sala: lo que firmase (una aplicación modificada) después de las votaciones no se ve...
  assert.equal(G.hidden(s2, { t: 'msg', a: F, ts: T0 + 5, n: 1, ch: 'general', text: 'hola' }), true)
  // ...pero el historial de antes de las votaciones, de quien fuera, se conserva
  assert.equal(G.hidden(s2, { t: 'msg', a: F, ts: T0 - 5, n: 1, ch: 'general', text: 'de antes' }), false)
})

test('épocas de llave: una por decisión que la renueva, con candidato ganador determinista y válido; quien aún no es miembro no la recibe', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  l.join(F, 5) // pendiente de admisión
  const p = l.prop(A, 10, 'echar', D)
  l.vote(B, 11, p)
  l.vote(C, 12, p)
  const box = 'Z'.repeat(60)
  const full = [[A, box], [B, box], [C, box]]
  const s0 = st(l)
  assert.deepEqual([s0.epochs.length, s0.epochs[0].ready, s0.epochs[0].remaining], [1, false, [A, B, C]], 'F no está en la lista: no recibe la llave nueva')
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
  const j = l.join(F, 2)
  l.dele(E, 3, D)
  l.vote(A, 4, j)
  l.vote(B, 5, j)
  l.vote(C, 6, j) // F entra
  const p = l.prop(A, 10, 'callar', C, HR)
  l.vote(B, 12, p)
  l.vote(D, 11, p, false, [E])
  l.dele(D, 14, B)
  const q = l.prop(B, 20, 'echar', E)
  l.vote(C, 21, q)
  l.vote(D, 22, q)
  l.vote(F, 23, q, true, [B])
  const box = 'Z'.repeat(60)
  l.add(A, 40, { k: 'epoch', p: q, box: [A, B, C, D, F].map((m) => [m, box]) })
  const norm = (s) => JSON.stringify({ g: s.genesis, m: [...s.members], x: [...s.expelled], p: [...s.proposals].map(([k, P]) => [k, P.status, P.at, P.yes, P.no, P.need, [...P.how], [...P.proxy]]), s: s.sanctions, e: s.epochs, d: [...s.delegations] })
  const ref = norm(G.derive(l.evs, { now: NOW }))
  for (let i = 0; i < 100; i++) {
    const mezcla = l.evs.slice().sort(() => Math.random() - 0.5)
    assert.equal(norm(G.derive(mezcla, { now: NOW })), ref)
  }
})

test('resumen para quien vuelve: lo decidido, cómo contó su voto, lo pendiente y lo caducado', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D, E])
  l.dele(E, 1, B)
  const p = l.prop(A, 100, 'callar', D, HR) // miembros sin D: A B C E → hacen falta 3
  l.vote(B, 110, p, true, [E]) // E estaba ausente: B votó también por él → A + B + E
  const q = l.prop(A, 200, 'echar', C) // abierta: B aún no ha votado
  const r = l.prop(B, 300, 'callar', C, HR)
  const s = st(l)
  const d = G.digest(s, E, T0 + 50)
  const dec = d.find((i) => i.k === 'decision')
  assert.deepEqual([dec.id, dec.s, dec.w, dec.mine.how, dec.mine.via, dec.mine.y], [p, 'callar', D, 'delegated', B, true], 'su voto contó a favor por medio de su representante, que votó mientras él estaba ausente')
  assert.ok(d.some((i) => i.k === 'open' && i.id === q), 'la abierta aparece: nadie ha votado por él')
  // cada aviso lleva CUÁNDO ocurrió (la interfaz solo enseña al arrancar lo anterior al arranque; las de ahora se ven en directo)
  assert.equal(d.find((i) => i.k === 'open' && i.id === q).at, T0 + 200, 'la abierta: cuándo se propuso, no null')
  assert.equal(dec.at, T0 + 110, 'la aprobada: cuándo se aprobó')
  assert.deepEqual(d.map((i) => i.at), d.map((i) => i.at).slice().sort((x, y) => x - y), 'en orden cronológico')
  assert.equal(G.digest(s, E, T0 + 150).some((i) => i.k === 'decision'), false, 'lo anterior a la última visita no se repite')
  assert.ok(r)
  const tarde = G.derive(l.evs, { now: T0 + 9 * 24 * HR })
  const exp = G.digest(tarde, E, T0 + 150).find((i) => i.k === 'expired')
  assert.ok(exp)
  assert.equal(exp.at, exp.ts + 7 * 24 * HR, 'la caducada: cuándo caducó')
  // quien pide entrar: se entera de que lo han admitido
  const m = log()
  m.gen(A, 0, [A, B, C])
  const j = m.join(F, 10)
  m.vote(A, 20, j)
  m.vote(B, 21, j)
  const dm = G.digest(st(m), F, T0)
  assert.ok(dm.some((i) => i.k === 'decision' && i.s === 'admitir' && i.w === F))
})

test('view: lo que necesita la interfaz', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  l.dele(B, 1, C)
  const j = l.join(F, 5)
  const p = l.prop(A, 10, 'callar', D, HR)
  const v = G.view(st(l), B, T0 + 20)
  assert.deepEqual([v.governed, v.me.role, v.me.delegate, v.voters, v.proposals.length, v.members.length], [true, 'miembro', C, 4, 2, 4])
  const vp = v.proposals.find((x) => x.id === p)
  assert.deepEqual([vp.need, vp.total, vp.canVote], [2, 3, true])
  const vj = v.proposals.find((x) => x.id === j)
  assert.deepEqual([vj.s, vj.w, vj.need, vj.total, vj.canVote], ['admitir', F, 3, 4, true])
  assert.deepEqual(G.view(st(l), C, T0 + 20).me.represents, [B], 'C ve quién lo eligió representante')
  const vf = G.view(st(l), F, T0 + 20)
  assert.equal(vf.me.role, 'pendiente')
  assert.equal(vf.proposals.find((x) => x.id === j).canVote, false, 'quien pide entrar no vota su admisión')
  assert.equal(G.view(st(l), H, T0 + 20).me.role, 'pendiente')
  assert.equal(G.view(G.derive([], { now: NOW }), A).governed, false)
})

// ───────────── La fecha de cada evento la pone su autor: no se le da el mando ─────────────

test('G1: quien solo tiene la llave no puede caducar las votaciones con una fecha lejana', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'callar', D, HR)
  l.join(F, 20 * 365 * 24 * HR) // fecha 20 años en el futuro, firmada por quien no es miembro
  l.join(I, 5 * 365 * 24 * HR)
  l.vote(B, 30, p)
  const s = st(l)
  assert.equal(s.proposals.get(p).status, 'approved', 'la votación sigue abierta y B puede votar')
  assert.ok(G.sanctionOf(s, D, 'callar', T0 + 60))
  assert.equal(s.proposals.size, 1, 'las peticiones fechadas en el futuro lejano no cuentan')
})

test('G1: tampoco vale la fecha lejana de un miembro; con el tiempo, lo que ya no es futuro sí cuenta', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'callar', D, HR)
  const lejos = T0 + 10 * 365 * 24 * HR
  l.add(C, lejos - T0, { k: 'vote', p: 'x'.repeat(64) + ':1', y: true }) // un evento de miembro con fecha absurda
  l.vote(B, 30, p)
  assert.equal(st(l).proposals.get(p).status, 'approved')
  // una derivación hecha cuando esa fecha ya no es futura SÍ lo tiene en cuenta (la regla es determinista dado «ahora»)
  assert.equal(G.derive(l.evs, { now: lejos + HR }).proposals.get(p).status, 'approved')
})

test('G1: la fecha efectiva de un autor no va hacia atrás (no se puede retroceder un voto para colarlo antes)', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 10, 'echar', D)
  l.vote(B, 100, p, false)
  const v = l.vote(B, 5, p, true) // intenta fecharse ANTES del voto anterior (y antes de la propuesta)
  const s = st(l)
  assert.equal(s.proposals.get(p).votes.get(B).ts, T0 + 100, 'se queda en la fecha del evento anterior del mismo autor')
  assert.ok(v)
})

test('G1b: lo que firma un callado con fecha futura o pasada tampoco se salta la sanción vigente', () => {
  const l = log()
  l.gen(A, 0, [A, B, C, D])
  const p = l.prop(A, 100, 'callar', D, 10 * MIN)
  l.vote(B, 110, p)
  const ahora = T0 + 105 // la sanción empezó a los 110: aún vigente
  const s = G.derive(l.evs, { now: T0 + 5 * MIN })
  const msg = (ts) => ({ t: 'msg', a: D, ts: T0 + ts, n: 1, ch: 'general', text: 'hola' })
  assert.equal(G.hidden(s, msg(200)), true, 'dentro de la ventana')
  assert.equal(G.hidden(s, msg(50 * MIN)), true, 'fechado después de que acabe, pero la sanción sigue vigente ahora')
  const fin = G.derive(l.evs, { now: T0 + 30 * MIN })
  assert.equal(G.hidden(fin, msg(50 * MIN)), false, 'terminada la sanción, lo posterior vuelve a verse')
  assert.equal(ahora < T0 + 110, true)
  // con la fecha efectiva (nunca menor que lo anterior del autor) tampoco vale fecharlo antes de la sanción
  assert.equal(G.hidden(s, msg(5), () => T0 + 200), true)
})

// ───────────── Reglas de la sala (propuesta «norma») ─────────────

test('reglas: cleanGov acepta solo reglas conocidas con d = 0|1', () => {
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'norma', x: 'adjuntos', d: 0 }), { k: 'prop', s: 'norma', w: null, d: 0, x: 'adjuntos' })
  assert.deepEqual(G.cleanGov({ k: 'prop', s: 'norma', x: 'musica', d: 1, w: A }), { k: 'prop', s: 'norma', w: null, d: 1, x: 'musica' }, 'no apunta a nadie')
  assert.equal(G.cleanGov({ k: 'prop', s: 'norma', x: 'inventada', d: 0 }), null)
  assert.equal(G.cleanGov({ k: 'prop', s: 'norma', x: 'adjuntos', d: 5 }), null)
  assert.equal(G.cleanGov({ k: 'prop', s: 'norma', x: 'adjuntos' }), null, 'falta decir permitir o prohibir')
  assert.equal(G.cleanGov({ k: 'prop', s: 'norma', d: 0 }), null)
  for (const k of G.POLICIES) assert.ok(G.cleanGov({ k: 'prop', s: 'norma', x: k, d: 0 }), k)
})

test('reglas: todo está permitido de entrada; se prohíbe y se vuelve a permitir votando (mayoría absoluta)', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  assert.deepEqual(Object.values(st(l).policy), [true, true, true, true, true])
  const p = l.prop(A, MIN, 'norma', null, 0, 'puertos')
  let S = st(l)
  assert.equal(S.policy.puertos, true, 'con un solo voto de tres aún no')
  assert.deepEqual([S.proposals.get(p).need, S.proposals.get(p).E.length], [2, 3], 'vota todo el mundo (no hay afectado)')
  l.vote(B, 2 * MIN, p, true)
  S = st(l)
  assert.equal(S.policy.puertos, false)
  assert.equal(S.policy.adjuntos, true, 'las demás reglas no cambian')
  assert.equal(G.policyAt(S, 'puertos', T0 + MIN), true, 'antes de aprobarse estaba permitido')
  assert.equal(G.policyAt(S, 'puertos', T0 + 2 * MIN), false)
  assert.equal(G.view(S, A, NOW).policy.puertos, false)
  // volver a permitirlo
  const q = l.prop(C, 3 * MIN, 'norma', null, 1, 'puertos')
  l.vote(A, 4 * MIN, q, true)
  S = st(l)
  assert.equal(S.policy.puertos, true)
  assert.equal(G.policyAt(S, 'puertos', T0 + 3.5 * MIN), false, 'entre medias estuvo prohibido')
})

test('reglas: no se propone lo que ya está así, ni dos votaciones iguales, y una sala de uno sí puede fijar sus reglas', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  assert.equal(st(l).check(A, T0 + MIN, { s: 'norma', x: 'musica', d: 1 }), 'same', 'ya está permitido')
  assert.equal(st(l).check(A, T0 + MIN, { s: 'norma', x: 'musica', d: 0 }), null)
  assert.equal(st(l).check(A, T0 + MIN, { s: 'norma', x: 'inventada', d: 0 }), 'bad')
  l.prop(A, MIN, 'norma', null, 0, 'musica')
  assert.equal(st(l).check(B, T0 + 2 * MIN, { s: 'norma', x: 'musica', d: 0 }), 'duplicate')
  assert.equal(st(l).check(B, T0 + 2 * MIN, { s: 'norma', x: 'control', d: 0 }), null, 'otra regla sí')
  const solo = log()
  solo.gen(A, 0, [A])
  const p = solo.prop(A, MIN, 'norma', null, 0, 'adjuntos')
  assert.equal(G.derive(solo.evs, { now: NOW }).policy.adjuntos, false, 'quien está solo decide solo (a diferencia de sancionar a otro)')
  assert.ok(p)
})

test('reglas: un no miembro o un expulsado no puede proponerlas ni votarlas, y caducan como cualquier propuesta', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  assert.equal(st(l).check(D, T0 + MIN, { s: 'norma', x: 'musica', d: 0 }), 'no-voter')
  const p = l.prop(A, MIN, 'norma', null, 0, 'musica')
  l.vote(D, 2 * MIN, p, true) // ajeno
  assert.equal(st(l).policy.musica, true)
  assert.equal(G.derive(l.evs, { now: T0 + 8 * 24 * HR }).proposals.get(p).status, 'expired')
})

test('reglas: los adjuntos de mensajes escritos con la regla vigente se ocultan (y los de antes no)', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  const p = l.prop(A, 10 * MIN, 'norma', null, 0, 'adjuntos')
  l.vote(B, 11 * MIN, p, true)
  const S = st(l)
  const con = (ts, att) => ({ t: 'msg', a: B, n: 99, ts: T0 + ts, ch: 'general', text: 'hola', ...(att ? { att: [{ h: 'x' }] } : {}) })
  assert.equal(G.hidden(S, con(5 * MIN, true)), false, 'antes de la regla se ve')
  assert.equal(G.hidden(S, con(20 * MIN, true)), true, 'después, no')
  assert.equal(G.hidden(S, con(20 * MIN, false)), false, 'un mensaje de texto sigue viéndose')
})

test('reglas: el resultado no depende del orden en que llegan los eventos', () => {
  const l = log()
  l.gen(A, 0, [A, B, C])
  const p = l.prop(A, MIN, 'norma', null, 0, 'control')
  l.vote(B, 2 * MIN, p, true)
  const q = l.prop(C, 3 * MIN, 'norma', null, 0, 'envio')
  l.vote(A, 4 * MIN, q, false)
  const want = JSON.stringify(st(l).policy)
  for (let i = 0; i < 30; i++) {
    const evs = [...l.evs].sort(() => Math.random() - 0.5)
    assert.equal(JSON.stringify(G.derive(evs, { now: NOW }).policy), want)
  }
})
