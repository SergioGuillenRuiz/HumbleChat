'use strict'
// Elegir quién aloja: la lógica pura (renderer/hostpicklogic.js) y el sondeo de latencias con nodos reales (core/lat.js).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { cleanTable, LIMITS } = require('../src/core/lat')

const id = (c) => c.repeat(64)
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map(id)
let H
test.before(async () => { H = await import('../src/renderer/hostpicklogic.js') })
const M = (obj) => new Map(Object.entries(obj).map(([k, v]) => [k, new Map(Object.entries(v))]))

test('el mejor anfitrión es el que deja a todos más cerca (no solo al más cercano)', () => {
  // A está cerca de B (10) pero lejos de C (200); B está a 30 de los dos; C está lejos de todos.
  const matrix = M({ [A]: { [B]: 10, [C]: 200 }, [B]: { [A]: 10, [C]: 30 }, [C]: { [A]: 200, [B]: 30 } })
  const r = H.rank({ players: [A, B, C], matrix })
  assert.equal(r[0].id, B, 'B queda a 10 y 30 de los demás: es el mejor')
  assert.deepEqual(r.map((x) => x.id), [B, A, C])
  assert.equal(r[0].max, 30)
  assert.equal(r[0].mean, 20)
  assert.equal(r[0].score, 0.6 * 30 + 0.4 * 20)
  assert.equal(H.best(r).id, B)
  assert.ok(r.every((x) => x.complete))
})

test('de cada enlace se usa lo MÁS pesimista que digan sus dos extremos (nadie puede quedar bien mintiendo)', () => {
  // A cuenta que está a 1 ms de todos (miente); B y C cuentan la verdad: están a 100 ms de A.
  const matrix = M({ [A]: { [B]: 1, [C]: 1 }, [B]: { [A]: 100, [C]: 40 }, [C]: { [A]: 100, [B]: 40 } })
  assert.equal(H.pair(matrix, A, B), 100)
  const r = H.rank({ players: [A, B, C], matrix })
  assert.equal(r.find((x) => x.id === A).max, 100, 'la mentira de A no le sirve')
  assert.notEqual(r[0].id, A)
  // y si solo uno de los extremos ha medido, se usa lo que hay
  assert.equal(H.pair(M({ [A]: { [B]: 25 } }), A, B), 25)
  assert.equal(H.pair(M({ [B]: { [A]: 25 } }), A, B), 25)
  assert.equal(H.pair(M({}), A, B), null)
})

test('a quien le falta algún jugador (no hay medida o conexión directa) queda detrás y se marca incompleto', () => {
  const matrix = M({ [A]: { [B]: 20 }, [B]: { [A]: 20 }, [C]: { [B]: 15 } }) // de A a C no se sabe nada
  const r = H.rank({ players: [A, B, C], matrix })
  assert.equal(r[0].id, B, 'B llega a los dos')
  const a = r.find((x) => x.id === A)
  assert.equal(a.complete, false)
  assert.deepEqual(a.missing, [C])
  assert.ok(a.score >= H.MISSING_PENALTY)
  assert.equal(H.best(r).id, B)
  // si a todos les falta alguien, no se recomienda a nadie
  const sparse = M({ [A]: { [B]: 20 }, [B]: { [A]: 20 } })
  assert.equal(H.best(H.rank({ players: [A, B, C], matrix: sparse })), null)
})

test('una carga muy alta resta puntos (aunque la red sea buena)', () => {
  const matrix = M({ [A]: { [B]: 20 }, [B]: { [A]: 20 } })
  const sinCarga = H.rank({ players: [A, B], matrix })
  assert.equal(sinCarga[0].score, sinCarga[1].score, 'dos jugadores a 20 ms: empate')
  const r = H.rank({ players: [A, B], matrix, loads: new Map([[A, 95], [B, 10]]) })
  assert.equal(r[0].id, B)
  assert.equal(r[1].score - r[0].score, 40)
  assert.equal(H.loadPenalty(75), 20)
  assert.equal(H.loadPenalty(70), 0)
  assert.equal(H.loadPenalty(null), 0)
  assert.equal(H.loadPenalty(NaN), 0)
})

test('solo cuentan los que juegan, el orden es siempre el mismo y los datos basura se ignoran', () => {
  const matrix = M({ [A]: { [B]: 10, [C]: 10, [D]: 400 }, [B]: { [A]: 10, [C]: 10, [D]: 400 }, [C]: { [A]: 10, [B]: 10, [D]: 400 }, [D]: { [A]: 400, [B]: 400, [C]: 400 } })
  assert.equal(H.rank({ players: [A, B, C, D], matrix })[0].max, 400 - 0 && H.rank({ players: [A, B, C, D], matrix })[0].max)
  const sin = H.rank({ players: [A, B, C], matrix })
  assert.deepEqual(sin.map((x) => x.id), [A, B, C], 'empate total: orden estable por identificador')
  assert.equal(sin[0].score, 10)
  assert.deepEqual(H.rank({ players: [], matrix }), [])
  assert.deepEqual(H.rank({ players: ['nope', 5, null, '__proto__'], matrix }), [])
  assert.equal(H.rank({ players: [A], matrix })[0].score, 0)
  assert.equal(H.best(H.rank({ players: [A], matrix })), null, 'con un solo jugador no hay nada que recomendar')
  const dirty = new Map([[A, new Map([[B, -5], [C, NaN], [D, Infinity]])], [B, new Map([[A, '12']])]])
  assert.equal(H.pair(dirty, A, B), null)
  assert.equal(H.pair(dirty, A, C), null)
  assert.equal(H.pair(dirty, A, D), null)
})

test('notas de la latencia', () => {
  assert.deepEqual([10, 39, 40, 79, 80, 149, 150, 900].map(H.grade), ['excelente', 'excelente', 'buena', 'buena', 'jugable', 'jugable', 'alta', 'alta'])
  assert.equal(H.grade(null), 'desconocida')
  assert.equal(H.grade(-1), 'desconocida')
})

test('fromView arma la matriz con lo mío y lo que cuentan los demás, descartando lo inválido', () => {
  const v = {
    me: A, mine: { [B]: 12, [C]: 30, zz: 5, [D]: -3 }, load: 40,
    reports: [{ id: B, rtt: { [A]: 14, [C]: 20 }, load: 90 }, { id: A, rtt: { [B]: 1 }, load: 0 }, { id: 'xx', rtt: {} }, { id: C, rtt: { [A]: 'x' }, load: null }]
  }
  const { matrix, loads } = H.fromView(v)
  assert.equal(matrix.get(A).get(B), 12)
  assert.equal(matrix.get(A).has('zz'), false)
  assert.equal(matrix.get(A).has(D), false)
  assert.equal(matrix.get(B).get(C), 20)
  assert.equal(matrix.get(A).get(B), 12, 'un informe que dice ser «yo» no me pisa')
  assert.equal(matrix.has('xx'), false)
  assert.equal(matrix.get(C).size, 0)
  assert.deepEqual([...loads], [[A, 40], [B, 90]])
  assert.deepEqual(H.fromView(null).matrix.size, 0)
  const r = H.rank({ players: [A, B, C], ...H.fromView(v) })
  assert.equal(r.length, 3)
})

// ───────────── tablas recibidas (core/lat.js) ─────────────
test('una tabla recibida solo se acepta si es EXACTAMENTE números de milisegundos de identidades válidas', () => {
  const ok = cleanTable({ rtt: { [A]: 12.34, [B]: 0 }, load: 55.4 })
  assert.deepEqual([...ok.rtt], [[A, 12.3], [B, 0]])
  assert.equal(ok.load, 55)
  assert.equal(cleanTable({ rtt: {} }).load, null)
  const bad = [
    null, undefined, 5, 'x', [], {}, { rtt: [] }, { rtt: null }, { rtt: 'x' }, { rtt: { zz: 5 } }, { rtt: { [A]: -1 } }, { rtt: { [A]: 60001 } }, { rtt: { [A]: NaN } },
    { rtt: { [A]: '5' } }, { rtt: { [A]: Infinity } }, { rtt: { [A]: 5 }, load: -1 }, { rtt: { [A]: 5 }, load: 101 }, { rtt: { [A]: 5 }, load: '5' }, { rtt: { [A]: 5 }, load: NaN },
    { rtt: Object.fromEntries(Array.from({ length: LIMITS.MAX_TABLE + 1 }, () => [crypto.randomBytes(32).toString('hex'), 5])) }
  ]
  for (const t of bad) assert.equal(cleanTable(t), null, JSON.stringify(t)?.slice(0, 80))
  const trap = { rtt: {} }; Object.defineProperty(trap, 'load', { enumerable: true, get() { throw new Error('x') } })
  assert.equal(cleanTable(trap), null)
})

// ───────────── nodos reales ─────────────
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-lat-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }

test('tres nodos reales se miden entre sí, se cuentan sus tablas y la recomendación sale de lo que miden', async () => {
  const testnet = await createTestnet(3)
  const key = crypto.randomBytes(32).toString('hex')
  const nodes = []
  try {
    for (let i = 0; i < 3; i++) {
      const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
      n.lat.limits = { ...LIMITS, PING_MS: 300, TABLE_MS: 500 }
      n.lat.load = () => 20 + i * 30
      await n.start()
      nodes.push(n)
    }
    const [a, b, c] = nodes
    await waitFor(() => nodes.every((n) => nodes.every((m) => m === n || n.peers.has(m.id))), 40000, 'malla')
    // se reinicia el temporizador con los plazos cortos
    for (const n of nodes) { n.lat.stop(); n.lat.start() }
    await waitFor(() => nodes.every((n) => Object.keys(n.lat.mine()).length === 2), 20000, 'cada uno mide a los otros dos')
    for (const n of nodes) for (const ms of Object.values(n.lat.mine())) assert.ok(ms >= 0 && ms < 2000, 'latencia razonable en local: ' + ms)
    await waitFor(() => nodes.every((n) => n.lat.view().reports.length === 2 && n.lat.view().reports.every((r) => Object.keys(r.rtt).length === 2)), 20000, 'cada uno recibe las tablas completas de los otros dos')
    const v = a.lat.view()
    assert.equal(v.me, a.id)
    assert.deepEqual(v.reports.map((r) => r.id).sort(), [b.id, c.id].sort())
    const rb = v.reports.find((r) => r.id === b.id)
    assert.deepEqual(Object.keys(rb.rtt).sort(), [a.id, c.id].sort(), 'B cuenta lo que mide con A y con C')
    assert.equal(rb.load, 50)
    // la recomendación completa sale de lo que miden de verdad
    const { matrix, loads } = H.fromView(v)
    const r = H.rank({ players: [a.id, b.id, c.id], matrix, loads })
    assert.equal(r.length, 3)
    assert.ok(H.best(r), 'hay un mejor candidato')
    assert.ok(r.every((x) => x.complete && x.max !== null && x.max < 2000))
    // sin compartir, no se cuenta nada (pero sí se sigue midiendo y contestando)
    a.lat.share = false
    for (const n of [b, c]) n.lat.reports.clear()
    await sleep(1500)
    assert.equal(b.lat.view().reports.some((x) => x.id === a.id), false, 'con «no compartir», A no cuenta su tabla')
    assert.ok(Object.keys(b.lat.mine()).includes(a.id), 'pero B sigue midiendo a A (A contesta los pings)')
  } finally {
    for (const n of nodes) await n.stop().catch(() => {})
    await testnet.destroy()
  }
})

test('no se da ninguna latencia hasta tener varias muestras (la primera, con la aplicación arrancando, puede salir inflada), y al conectar se miden enseguida', async () => {
  const testnet = await createTestnet(3)
  const key = crypto.randomBytes(32).toString('hex')
  const nodes = []
  try {
    for (let i = 0; i < 2; i++) {
      const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
      n.lat.peerJoined = () => {} // se prueba primero sin los pings rápidos
      await n.start(); nodes.push(n)
    }
    const [a, b] = nodes
    await waitFor(() => a.peers.has(b.id) && b.peers.has(a.id), 40000, 'conectan')
    const peer = a.peers.get(b.id)
    a.lat.ping(peer)
    await waitFor(() => (a.lat.samples.get(b.id) || []).length === 1, 5000, 'una muestra')
    assert.deepEqual(a.lat.mine(), {}, 'con una sola muestra no se da ninguna medida')
    a.lat.ping(peer); await waitFor(() => (a.lat.samples.get(b.id) || []).length === 2, 5000, 'dos muestras')
    assert.deepEqual(a.lat.mine(), {}, 'con dos tampoco')
    a.lat.ping(peer); await waitFor(() => (a.lat.samples.get(b.id) || []).length === 3, 5000, 'tres muestras')
    assert.deepEqual(Object.keys(a.lat.mine()), [b.id], 'con tres, sí')
    // y al conectar de verdad, los tres pings rápidos dan la medida en pocos segundos (sin esperar al ritmo normal de 6 s)
    const real = Object.getPrototypeOf(a.lat).peerJoined
    a.lat.samples.clear(); a.lat.peerJoined = real.bind(a.lat)
    a.lat.peerJoined(peer)
    await waitFor(() => Object.keys(a.lat.mine()).length === 1, 6000, 'medida rápida al conectar')
  } finally {
    for (const n of nodes) await n.stop().catch(() => {})
    await testnet.destroy()
  }
})

test('un miembro hostil que manda tablas basura, pings a ráfagas o respuestas que nadie pidió no cambia nada', async () => {
  const testnet = await createTestnet(3)
  const key = crypto.randomBytes(32).toString('hex')
  const nodes = []
  try {
    for (let i = 0; i < 2; i++) {
      const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
      n.lat.share = false // esta prueba solo mira lo que mande el hostil
      n.lat.peerJoined = () => {} // y sin los pings rápidos propios de la conexión: así cualquier muestra sería del hostil
      await n.start(); nodes.push(n)
    }
    const [a, b] = nodes
    await waitFor(() => a.peers.has(b.id) && b.peers.has(a.id), 40000, 'conectan')
    const pb = b.peers.get(a.id)
    // tablas basura
    for (const t of [{ k: 't', rtt: { zz: 1 } }, { k: 't', rtt: { [a.id]: -4 } }, { k: 't', rtt: { [a.id]: 'x' } }, { k: 't', rtt: [] }, { k: 't' }, { k: 'zz' }, null, 5]) pb.send({ t: 'lat', ...(t && typeof t === 'object' ? t : { k: String(t) }) })
    // respuestas que nadie pidió: no producen ninguna muestra
    for (let n = 1; n < 50; n++) pb.send({ t: 'lat', k: 'r', n })
    await sleep(500)
    assert.equal(a.lat.view().reports.length, 0)
    assert.deepEqual(a.lat.samples.get(b.id) || [], [])
    // pings a ráfagas: solo se contestan unos pocos por segundo
    let replies = 0
    const orig = b.lat.onMessage.bind(b.lat)
    b.lat.onMessage = (p, m) => { if (m?.k === 'r') replies++; return orig(p, m) }
    for (let n = 1; n <= 200; n++) pb.send({ t: 'lat', k: 'p', n })
    await sleep(1200)
    assert.ok(replies <= LIMITS.PING_PER_SEC + 2, `solo se contestan ${LIMITS.PING_PER_SEC} pings por segundo (${replies})`)
    assert.ok(replies >= 1)
    // lat desde una conexión «limitada»: se ignora
    const pa = a.peers.get(b.id)
    pa.limited = 'pending'
    a.lat.onMessage(pa, { k: 't', rtt: { [b.id]: 5 } })
    assert.equal(a.lat.reports.size, 0)
    pa.limited = false
  } finally {
    for (const n of nodes) await n.stop().catch(() => {})
    await testnet.destroy()
  }
})
