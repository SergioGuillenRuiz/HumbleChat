'use strict'
// Topes de la red entre miembros: una petición de historial no cuesta el historial entero cada vez (R1), las señales de llamada
// no inundan la interfaz (R1) y quien no es miembro no puede llenar el disco con autores inventados (S1). Nodos reales.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const sodium = require('sodium-native')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { sign } = require('../src/core/sign')
const { Bucket } = require('../src/core/portproto')

const newKey = () => crypto.randomBytes(32).toString('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-lim-'))
async function waitFor(fn, ms = 30000, what = 'condición') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('timeout esperando: ' + what)
}
let testnet
const nodes = []
const GOV = { cfg: { TURN_MS: 400 }, tickMs: 300, constituteMs: 600, offlineMs: 1500 }
async function spawn(key, o = {}) {
  const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 2000, maxMs: 4000, connectedMs: 60000 }, gov: GOV, ...o })
  await n.start()
  nodes.push(n)
  return n
}
test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const n of nodes.splice(0)) await n.stop().catch(() => {}) })
test.after(async () => { for (const n of nodes) await n.stop().catch(() => {}); await testnet.destroy() })

/** Una conexión de mentira: lo que le mandan queda apuntado. Con los mismos cubos que la de verdad. */
function fakePeer(id = 'f'.repeat(64), lim = { bytesRate: 100 * 1024, bytesBurst: 512 * 1024 }) {
  const t0 = Date.now()
  const sent = []
  const p = {
    id, ready: true, limited: false, closed: false, sent, gapAsked: new Map(), strangerEv: 0,
    send: (m) => sent.push(m), close() { this.closed = true },
    syncReq: new Bucket(2, 20, t0), syncBytes: new Bucket(lim.bytesRate, lim.bytesBurst, t0), sigBytes: new Bucket(256 * 1024, 1024 * 1024, t0)
  }
  return p
}
const bytesOf = (sent) => sent.filter((m) => m.t === 'evs').reduce((n, m) => n + JSON.stringify(m).length, 0)

/** Un evento firmado por un autor inventado. */
function stranger(n = 1, text = 'hola') {
  const pk = Buffer.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const sk = Buffer.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_keypair(pk, sk)
  const mk = (i, t = text) => { const ev = { a: pk.toString('hex'), n: i, ts: Date.now(), t: 'msg', ch: 'general', text: t }; ev.sig = sign(sk, ev); return ev }
  return { id: pk.toString('hex'), mk }
}

test('R1: pedir el historial una y otra vez no sale gratis: tope de bytes por conexión y de peticiones', async () => {
  // Un lote real (200 mensajes de ~3,3 KiB) pesa ~650 KiB: el presupuesto es de 2 MiB para que cada lote se cobre entero (el cobro máximo por lote es la mitad
  // del presupuesto) y quepan justo 3; el cuarto necesita ~5 s de reposición. Con un presupuesto más pequeño el cobro de un lote sería menor que su tamaño real
  // y el total dependería de microsegundos de reposición (la prueba salía a veces con 2 lotes y a veces con 1).
  const lim = { bytesRate: 100 * 1024, bytesBurst: 2 * 1024 * 1024 }
  const a = await spawn(newKey(), { founder: true, syncLimits: lim })
  const big = 'x'.repeat(3000)
  for (let i = 0; i < 1000; i++) a.send('general', big + i) // ~3,3 MiB de historial: más que el presupuesto
  const peer = fakePeer('f'.repeat(64), lim)
  for (let i = 0; i < 200; i++) a._onSync(peer, { vec: {} }) // el atacante repite la misma petición de 260 bytes
  const total = bytesOf(peer.sent)
  assert.ok(total <= 2 * 1024 * 1024 + 300 * 1024, `solo sale el presupuesto de la conexión, no el historial por petición (${(total / 1048576).toFixed(2)} MiB)`)
  assert.ok(total > 100 * 1024, 'pero sí se le sirve lo que cabe en el presupuesto')
  assert.ok(peer.sent.some((m) => m.t === 'more'), 'y se le dice que pida más tarde')
  assert.ok(peer.sent.length < 20 * 40, 'las peticiones por encima del ritmo ni se contestan')
})

test('R1: quien pide con lo que ya tiene acaba recibiendo TODO el historial aunque exceda el presupuesto (se pone al día por tandas)', async () => {
  const K = newKey()
  const lim = { bytesRate: 300 * 1024, bytesBurst: 200 * 1024, retryMs: 300 } // historial ~1 MiB: necesita varias tandas
  const a = await spawn(K, { founder: true, syncLimits: lim })
  const big = 'y'.repeat(3000)
  for (let i = 0; i < 350; i++) a.send('general', big + i)
  const b = await spawn(K, { joining: true, syncLimits: lim })
  await waitFor(() => a.govView().proposals.some((p) => p.s === 'admitir'), 90000, 'llega la petición')
  const pid = a.govView().proposals.find((p) => p.s === 'admitir').id
  a.vote(pid, true)
  await waitFor(() => b.govView().me.role === 'miembro', 90000, 'admitido') // el gobierno va PRIMERO: no espera a todo el historial
  await waitFor(() => b.history('general', { limit: 5000 }).length >= 350, 90000, 'b recibe los 350 mensajes por tandas')
  assert.equal(b.history('general', { limit: 5000 }).length, 350)
})

test('R1: las señales de llamada se aceptan con un tope de bytes por conexión', async () => {
  const a = await spawn(newKey(), { founder: true })
  const got = []
  a.on('signal', (id, d) => got.push(d))
  const peer = fakePeer()
  const data = 'z'.repeat(60 * 1024)
  for (let i = 0; i < 600; i++) a._onMessage(peer, { t: 'sig', data })
  assert.ok(got.length >= 10, `las primeras sí pasan (${got.length})`)
  assert.ok(got.length <= 25, `el resto no llega a la interfaz (${got.length} de 600)`)
})

test('S1: autores inventados con firma válida no llenan el disco: tope por conexión y por autor, y los miembros no se ven afectados', async () => {
  const a = await spawn(newKey(), { founder: true })
  await waitFor(() => a.govView().governed, 20000, 'sala con votaciones')
  const before = a.store.events.size
  const peer = fakePeer()
  const lote = []
  for (let i = 0; i < 1500; i++) lote.push(stranger().mk(1))
  for (let i = 0; i < lote.length; i += 100) a._ingest(peer, lote.slice(i, i + 100))
  assert.ok(a.store.events.size - before <= 300, `una conexión no mete más de 300 eventos de desconocidos (${a.store.events.size - before})`)
  // un solo autor desconocido, otra conexión: tope por autor
  const s = stranger()
  const peer2 = fakePeer('e'.repeat(64))
  a._ingest(peer2, Array.from({ length: 60 }, (_, i) => s.mk(i + 1, 'm' + i)))
  assert.equal(a.store.counts.get(s.id), 20, 'un desconocido deja como mucho 20 eventos')
  // un miembro (el propio nodo) no tiene tope
  for (let i = 0; i < 60; i++) a.send('general', 'mío ' + i)
  assert.ok(a.store.counts.get(a.id) >= 60)
})

test('S1: al admitir a alguien se vuelve a pedir lo que los topes habían dejado fuera', async () => {
  const K = newKey()
  const a = await spawn(K, { founder: true })
  const b = await spawn(K, { joining: true })
  await waitFor(() => a.govView().proposals.some((p) => p.s === 'admitir'), 90000, 'petición')
  a.vote(a.govView().proposals.find((p) => p.s === 'admitir').id, true)
  await waitFor(() => b.govView().me.role === 'miembro' && a.peers.has(b.id) && b.peers.has(a.id), 90000, 'admitido y conectado')
  for (let i = 0; i < 40; i++) b.send('general', 'de b ' + i) // más que el tope de un desconocido
  await waitFor(() => a.history('general', { limit: 100 }).filter((e) => e.text.startsWith('de b ')).length === 40, 60000, 'a recibe los 40 de un miembro')
})

test('R1: al servir historial, el gobierno va PRIMERO (quien pide entrar no espera a que pase todo el historial para saber que lo admitieron)', async () => {
  const a = await spawn(newKey(), { founder: true, syncLimits: { bytesRate: 100 * 1024, bytesBurst: 256 * 1024 } })
  await waitFor(() => a.govView().governed, 20000, 'sala con votaciones')
  for (let i = 0; i < 300; i++) a.send('general', 'z'.repeat(3000) + i)
  a.createChannel('text', 'ultimo') // un evento no-msg al final de la cadena
  const peer = fakePeer()
  peer.syncBytes = new Bucket(100 * 1024, 256 * 1024, Date.now())
  a._onSync(peer, { vec: {} })
  const first = peer.sent.find((m) => m.t === 'evs')
  assert.ok(first.list.every((e) => e.t === 'gov') && first.list.length >= 1, 'lo primero que sale es solo gobierno')
  assert.ok(peer.sent.some((m) => m.t === 'more'), 'y el resto se sirve por tandas')
})
