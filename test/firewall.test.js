'use strict'
// Direcciones (IP): solo los miembros las ven. Con nodos reales sobre una DHT local: quien llega con el código sin ser admitido no
// obtiene ninguna conexión (y por tanto ninguna dirección), ni aunque su aplicación esté modificada.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')

const newKey = () => crypto.randomBytes(32).toString('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-gov-'))
async function waitFor(fn, ms = 20000, what = 'condición') {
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
  const dir = o.dir || tmp()
  const { dir: _d, ...rest } = o
  const n = new ChatNode({ dir, groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 2000, maxMs: 4000, connectedMs: 60000 }, gov: GOV, ...rest })
  n.testDir = dir
  await n.start()
  nodes.push(n)
  return n
}
const role = (n) => n.govView().me.role
const connected = (...ns) => ns.every((n) => ns.filter((m) => m !== n).every((m) => n.peers.has(m.id)))
const entryOf = (n, who) => n.govView().proposals.find((p) => p.s === 'admitir' && p.w === who.id)

/** Los miembros `out` votan a favor de admitir a `n` (los que hagan falta: tras aprobarse, los demás ya no pueden). */
async function admitir(out, n) {
  await waitFor(() => out.every((x) => entryOf(x, n)), 60000, 'llega la petición de entrada a todos') // con la máquina cargada (CI) la DHT local puede tardar
  const id = entryOf(out[0], n).id
  for (const m of out) { try { m.vote(id, true) } catch { /* ya aprobada */ } }
  await waitFor(() => [...out, n].every((x) => role(x) === 'miembro'), 30000, 'queda admitido en todos')
}

/** Fundador + gente admitida por votación, todos miembros y conectados entre sí. */
async function sala(cuantos) {
  const K = newKey()
  const a = await spawn(K, { founder: true })
  const out = [a]
  for (let i = 1; i < cuantos; i++) {
    const n = await spawn(K, { joining: true }) // llega con el código de la sala y nada más
    await admitir(out, n)
    out.push(n)
  }
  await waitFor(() => connected(...out), 60000, 'malla completa')
  await waitFor(() => out.every((n) => n.govView().members.length === cuantos), 15000, 'todos ven a todos como miembros')
  return { K, nodes: out }
}

test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const n of nodes.splice(0)) await n.stop().catch(() => {}) }) // cada prueba parte de cero: con muchos nodos vivos la DHT local se ralentiza
test.after(async () => {
  for (const n of nodes) await n.stop().catch(() => {})
  await testnet.destroy()
})

test('direcciones (IP): una aplicación modificada que se anuncia, llama a todos y deja pasar todo, sin ser miembro, no consigue ninguna conexión', async () => {
  const { K, nodes: [a, b] } = await sala(2)
  const x = new ChatNode({ dir: tmp(), groupKey: K, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 }, gov: GOV }) // sin `joining`: se anuncia y llama a todo
  x._firewall = () => false // y acepta a cualquiera
  const conns = []
  await x.start()
  nodes.push(x)
  x.swarm.on('connection', (c) => conns.push(c))
  await new Promise((r) => setTimeout(r, 8000)) // da tiempo de sobra a que se descubran y se llamen
  assert.equal(conns.length, 0, 'ninguna conexión: sin conexión no hay dirección que ver')
  assert.equal(x.swarm.connections.size, 0)
  for (const n of [a, b]) assert.ok(![...n.swarm.connections].some((c) => Buffer.from(c.remotePublicKey).equals(x.identity.keyPair.publicKey)), 'ningún miembro conectó con él')
})

test('direcciones (IP): quien llama a la puerta no hace que se lea el buzón sin límite', async () => {
  const { nodes: [a] } = await sala(2)
  let fetches = 0
  const orig = a._fetchJoin.bind(a)
  a._fetchJoin = async (h) => { fetches++; return orig(h) }
  for (let i = 0; i < 80; i++) a._knock(crypto.randomBytes(32).toString('hex')) // 80 desconocidos llamando a la vez
  assert.ok(fetches <= 20, `como mucho 20 lecturas por minuto (hubo ${fetches})`)
  const same = crypto.randomBytes(32).toString('hex')
  const before = fetches
  a._knock(same); a._knock(same); a._knock(same)
  assert.ok(fetches - before <= 1, 'el mismo que insiste no se vuelve a leer enseguida')
})

test('direcciones (IP): una petición de entrada solo vale para su sala', async () => {
  const { K, nodes: [a, b] } = await sala(2)
  const w = await spawn(newKey(), { joining: true }) // llega con el código de OTRA sala
  await new Promise((r) => setTimeout(r, 4000))
  assert.ok(!entryOf(a, w) && !entryOf(b, w), 'su petición no abre ninguna votación en una sala a la que no se dirige')
  assert.notEqual(w._roomTag(), a._roomTag())
  assert.equal(a._roomTag(), b._roomTag(), 'los miembros comparten la etiqueta')
  assert.ok(K)
})
