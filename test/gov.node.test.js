'use strict'
// Gobierno de la sala con nodos reales sobre una DHT local: constitución, invitaciones, votar, callar, delegar, expulsar,
// cambio de llave y que quien estuvo ausente la reciba al volver.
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
const GOV = { cfg: { PROBATION_MS: 0, TURN_MS: 400 }, tickMs: 300, constituteMs: 600 }
async function spawn(key, o = {}) {
  const dir = o.dir || tmp()
  const { dir: _d, ...rest } = o
  const n = new ChatNode({ dir, groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 2000, maxMs: 4000, connectedMs: 60000 }, gov: GOV, ...rest })
  n.testDir = dir
  await n.start()
  nodes.push(n)
  return n
}
const texts = (n, ch = 'general') => n.history(ch, { limit: 100 }).map((e) => e.text)
const role = (n) => n.govView().me.role
const connected = (...ns) => ns.every((n) => ns.filter((m) => m !== n).every((m) => n.peers.has(m.id)))

/** Fundador + invitados, todos votantes y conectados entre sí. */
async function sala(cuantos) {
  const K = newKey()
  const a = await spawn(K, { founder: true })
  const out = [a]
  for (let i = 1; i < cuantos; i++) {
    const inv = a.invite()
    const n = await spawn(K, { anchor: inv.anchor, joinNonce: inv.nonce })
    out.push(n)
    await waitFor(() => out.every((x) => x.govView().members.some((m) => m.id === n.id)), 60000, `entra el ${i + 1}º`) // con la máquina cargada (CI) la DHT local puede tardar
  }
  await waitFor(() => connected(...out), 60000, 'malla completa')
  await waitFor(() => out.every((n) => role(n) === 'votante'), 10000, 'todos votantes')
  return { K, nodes: out }
}

test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const n of nodes.splice(0)) await n.stop().catch(() => {}) }) // cada prueba parte de cero: con muchos nodos vivos la DHT local se ralentiza
test.after(async () => {
  for (const n of nodes) await n.stop().catch(() => {})
  await testnet.destroy()
})

test('una sala nueva se constituye sola, y quien entra con una invitación queda de miembro sin que nadie haga nada más', async () => {
  const { nodes: [a, b, c] } = await sala(3)
  for (const n of [a, b, c]) {
    const v = n.govView()
    assert.equal(v.governed, true)
    assert.equal(v.members.length, 3)
    assert.equal(v.anchor, a.govView().anchor)
  }
  // la invitación es de un solo uso: una segunda persona con la misma queda de visitante
  const inv = a.invite()
  const d = await spawn(a.groupKey, { anchor: inv.anchor, joinNonce: inv.nonce })
  await waitFor(() => d.govView().me.role === 'votante', 25000, 'D entra')
  assert.notEqual(a.invite().nonce, inv.nonce, 'tras usarse, la siguiente invitación es otra')
  const e = await spawn(a.groupKey, { anchor: inv.anchor, joinNonce: inv.nonce }) // la misma otra vez
  await waitFor(() => e.govView().governed && a.peers.has(e.id), 25000, 'E conectado')
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(role(e), 'visitante')
})

test('callar: se vota, hace falta más de la mitad, y los mensajes del callado dejan de verse (también para él lo que escribe)', async () => {
  const { nodes: [a, b, c, d] } = await sala(4)
  d.send('general', 'mensaje de D antes')
  await waitFor(() => texts(a).includes('mensaje de D antes'), 10000, 'llega el primero')
  a.propose({ s: 'callar', w: d.id, d: 3600000 }) // votantes sin D: A B C → hacen falta 2; A ya cuenta
  await waitFor(() => [b, c].every((n) => n.govView().proposals.length === 1), 10000, 'la propuesta llega')
  assert.equal(a.govView().proposals[0].status, 'open', 'uno solo no basta')
  assert.throws(() => d.vote(a.govView().proposals[0].id, true), /no puedes votar/, 'el afectado no vota')
  b.vote(b.govView().proposals[0].id, true)
  await waitFor(() => [a, b, c, d].every((n) => n.govView().proposals[0].status === 'approved'), 10000, 'aprobada en todos')
  assert.ok(d.govView().members.find((m) => m.id === d.id).muted, 'D sabe que está callado')
  d.send('general', 'mensaje de D callado')
  c.send('general', 'mensaje de C normal')
  await waitFor(() => texts(a).includes('mensaje de C normal'), 10000, 'los demás siguen')
  await new Promise((r) => setTimeout(r, 800))
  for (const n of [a, b, c]) {
    assert.ok(texts(n).includes('mensaje de D antes'), 'lo anterior se conserva')
    assert.ok(!texts(n).includes('mensaje de D callado'), 'lo de después no se ve')
  }
})

test('representantes: el voto va con quien lo representa y uno directo manda', async () => {
  const { nodes: [a, b, c, d, e] } = await sala(5)
  c.delegate(b.id)
  d.delegate(b.id)
  await waitFor(() => a.govView().members.filter((m) => m.delegate === b.id).length === 2, 10000, 'se saben los representantes')
  a.propose({ s: 'silenciar', w: e.id, d: 0 }) // votantes sin E: A B C D → hacen falta 3
  await waitFor(() => c.govView().proposals.length === 1, 10000, 'llega')
  const id = a.govView().proposals[0].id
  assert.equal(a.govView().proposals[0].yes, 1)
  b.vote(id, true) // A + B + C (por B) + D (por B) = 4
  await waitFor(() => [a, b, c, d, e].every((n) => n.govView().proposals[0].status === 'approved'), 10000, 'aprobada')
  const miC = c.govView().proposals[0].mine
  assert.deepEqual([miC.how, miC.via, miC.y], ['delegated', b.id, true])
  assert.equal(b.govView().proposals[0].mine.how, 'direct')
  // cambiar o quitar el representante vale en cualquier momento
  c.delegate(null)
  await waitFor(() => a.govView().members.find((m) => m.id === c.id).delegate === null, 10000, 'C quita su representante')
  assert.throws(() => c.delegate(c.id), /no puede ser tu representante/)
})

test('expulsar: se vota, se corta al expulsado, la llave cambia sola y quien estaba ausente la recibe al volver', async () => {
  const { K, nodes: [a, b, c, d, e] } = await sala(5)
  const cDir = c.testDir
  await c.stop() // C se va y no verá la votación
  await waitFor(() => !a.peers.has(c.id), 15000, 'se nota que C se fue')
  assert.equal(a.groupKey, K)
  a.propose({ s: 'echar', w: e.id }) // votantes sin E: A B C D → 3; C está ausente
  await waitFor(() => [b, d].every((n) => n.govView().proposals.length === 1), 10000, 'llega')
  const id = a.govView().proposals[0].id
  b.vote(id, true)
  assert.equal(a.govView().proposals[0].status, 'open', 'dos de cuatro no es más de la mitad')
  d.vote(id, true)
  await waitFor(() => a.govView().proposals[0].status === 'approved', 10000, 'aprobada')
  // E queda fuera: sin conexión, sabe que lo expulsaron y la llave de los demás cambia sin que nadie haga nada
  await waitFor(() => !a.peers.has(e.id) && !b.peers.has(e.id) && !d.peers.has(e.id), 15000, 'E desconectado')
  await waitFor(() => e.expelledMe, 15000, 'E se entera')
  await waitFor(() => [a, b, d].every((n) => n.epoch === 1 && n.groupKey !== K), 25000, 'los tres cambian de llave')
  assert.equal(a.groupKey, b.groupKey)
  assert.equal(b.groupKey, d.groupKey)
  assert.equal(e.groupKey, K, 'E se queda con la antigua, que ya no sirve')
  await waitFor(() => connected(a, b, d), 25000, 'los que se quedan se reencuentran con la llave nueva')
  a.send('general', 'tras la expulsión')
  await waitFor(() => texts(d).includes('tras la expulsión'), 10000, 'siguen hablando')
  assert.ok(!texts(e).includes('tras la expulsión'), 'E ya no recibe nada')
  assert.ok(!a.govView().members.find((m) => m.id === e.id) || a.govView().members.find((m) => m.id === e.id).role === 'expulsado')
  // C vuelve con la llave antigua: la gracia le entrega la nueva y se pone al día
  const c2 = await spawn(K, { dir: cDir })
  assert.equal(c2.groupKey, K)
  await waitFor(() => c2.groupKey === a.groupKey && c2.epoch === 1, 40000, 'C adopta la llave nueva')
  await waitFor(() => c2.peers.has(a.id) && c2.peers.has(b.id) && c2.peers.has(d.id), 30000, 'C vuelve a la malla')
  await waitFor(() => texts(c2).includes('tras la expulsión'), 15000, 'C recibe lo que se perdió')
  const vc = c2.govView()
  assert.equal(vc.proposals.find((p) => p.id === id).mine.how, 'none', 'C no votó: el aviso al volver se lo cuenta')
  const resumen = c2.govDigest()
  assert.ok(resumen.some((i) => i.k === 'decision' && i.id === id), 'el resumen de lo ocurrido incluye la expulsión')
  // E intenta volver con la llave antigua: se le cierra
  const e2 = await spawn(K, { dir: e.testDir })
  await new Promise((r) => setTimeout(r, 6000))
  assert.equal(e2.peers.size, 0, 'el expulsado no vuelve a entrar')
  assert.equal(e2.groupKey, K)
})

test('visitantes: entran con la llave pero no votan ni proponen hasta que un miembro los da de alta; renovar la llave los deja fuera', async () => {
  const { K, nodes: [a, b, c] } = await sala(3)
  const v = await spawn(K) // sin invitación
  await waitFor(() => a.peers.has(v.id) && v.govView().governed, 25000, 'V conectado')
  assert.equal(role(v), 'visitante')
  assert.throws(() => v.propose({ s: 'callar', w: a.id, d: 3600000 }), /Solo pueden proponer/)
  v.send('general', 'hola, soy un visitante') // puede escribir
  await waitFor(() => texts(a).includes('hola, soy un visitante'), 10000, 'se le oye')
  // dar de alta
  assert.throws(() => v.vouch(c.id), /ya es miembro|Solo los miembros/)
  b.vouch(v.id)
  await waitFor(() => role(v) === 'votante' && role(a) === 'votante', 15000, 'V es miembro')
  // otro visitante, y se renueva la llave sin echar a nadie
  const w = await spawn(K)
  await waitFor(() => a.peers.has(w.id), 25000, 'W conectado')
  a.propose({ s: 'llave' })
  await waitFor(() => b.govView().proposals.length === 1, 10000, 'llega')
  b.vote(b.govView().proposals[0].id, true)
  assert.equal(a.govView().proposals[0].need, 3, 'votantes: A B C V → hacen falta 3')
  c.vote(c.govView().proposals[0].id, true)
  await waitFor(() => [a, b, c, v].every((n) => n.epoch === 1), 30000, 'todos los miembros cambian de llave')
  await waitFor(() => !a.peers.has(w.id), 15000, 'W queda fuera')
  assert.equal(w.groupKey, K)
})

test('en una sala de dos nadie puede sancionar al otro', async () => {
  const { nodes: [a, b] } = await sala(2)
  assert.throws(() => a.propose({ s: 'echar', w: b.id }), /al menos dos votantes/)
})
