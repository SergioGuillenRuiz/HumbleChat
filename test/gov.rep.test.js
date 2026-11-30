'use strict'
// Gobierno de la sala con nodos reales sobre una DHT local (segunda parte): callar y representantes (solo votan por quien está
// ausente). La primera parte, en gov.node.test.js, cubre la constitución, entrar por votación, expulsar y el cambio de llave.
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
const texts = (n, ch = 'general') => n.history(ch, { limit: 100 }).map((e) => e.text)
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

test('callar: se vota, hace falta más de la mitad, y los mensajes del callado dejan de verse (también para él lo que escribe)', async () => {
  const { nodes: [a, b, c, d] } = await sala(4)
  d.send('general', 'mensaje de D antes')
  await waitFor(() => texts(a).includes('mensaje de D antes'), 10000, 'llega el primero')
  a.propose({ s: 'callar', w: d.id, d: 3600000 }) // miembros sin D: A B C → hacen falta 2; A ya cuenta
  await waitFor(() => [b, c].every((n) => n.govView().proposals.some((p) => p.s === 'callar')), 10000, 'la propuesta llega')
  const prop = (n) => n.govView().proposals.find((p) => p.s === 'callar')
  assert.equal(prop(a).status, 'open', 'uno solo no basta')
  assert.throws(() => d.vote(prop(a).id, true), /no puedes votar/, 'el afectado no vota')
  b.vote(prop(b).id, true)
  await waitFor(() => [a, b, c, d].every((n) => prop(n).status === 'approved'), 10000, 'aprobada en todos')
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

test('representantes: solo votan por quien está ausente; con la persona conectada no existe esa opción, y un voto directo manda', async () => {
  const { nodes: [a, b, c, d, e] } = await sala(5)
  const cDir = c.testDir
  c.delegate(b.id)
  d.delegate(b.id)
  await waitFor(() => a.govView().members.filter((m) => m.delegate === b.id).length === 2, 10000, 'se saben los representantes')
  assert.deepEqual(b.govView().me.represents.sort(), [c.id, d.id].sort(), 'B sabe a quién representa')
  a.propose({ s: 'silenciar', w: e.id, d: 0 }) // miembros sin E: A B C D → hacen falta 3
  await waitFor(() => [b, c, d].every((n) => n.govView().proposals.some((p) => p.s === 'silenciar')), 10000, 'llega')
  const prop = (n) => n.govView().proposals.find((p) => p.s === 'silenciar')
  const id = prop(a).id
  // C y D están conectados: el voto de B cuenta solo por B, aunque lo hayan elegido
  b.vote(id, true)
  await waitFor(() => prop(a).yes === 2, 10000, 'llega el voto de B')
  await new Promise((r) => setTimeout(r, 2500)) // más que el tiempo sin conexión exigido: aun así nadie está ausente
  assert.equal(prop(a).yes, 2)
  assert.equal(prop(a).status, 'open', 'A + B: el representante no vota por quien está conectado')
  assert.deepEqual(prop(b).covers, [])
  assert.equal(prop(c).mine.how, 'none')
  assert.equal(prop(d).mine.how, 'none')
  // C se desconecta: pasado el tiempo sin conexión, el voto de B cuenta también por él y se aprueba sin esperarle
  await c.stop()
  await waitFor(() => ['approved'].includes(prop(a).status), 25000, 'B vota también por C, que se ha ido')
  assert.deepEqual(prop(b).covers, [c.id])
  assert.equal(prop(d).mine.how, 'none', 'D sigue conectado: nadie votó por él')
  // al volver, C ve que su representante votó por él mientras no estaba
  const c2 = await spawn(a.groupKey, { dir: cDir })
  await waitFor(() => c2.govView().proposals.some((p) => p.id === id && p.status === 'approved'), 30000, 'C se pone al día')
  const mine = c2.govView().proposals.find((p) => p.id === id).mine
  assert.deepEqual([mine.how, mine.via, mine.y], ['delegated', b.id, true])
  assert.ok(c2.govDigest().some((i) => i.k === 'decision' && i.id === id && i.mine.how === 'delegated'))
  // cambiar o quitar el representante vale en cualquier momento
  c2.delegate(null)
  await waitFor(() => a.govView().members.find((m) => m.id === c2.id).delegate === null, 15000, 'C quita su representante')
  assert.throws(() => c2.delegate(c2.id), /no puede ser tu representante/)
})

test('representantes: el voto directo de quien vuelve gana al de su representante mientras la votación siga abierta', async () => {
  const { nodes: [a, b, c, d, e, f] } = await sala(6)
  const cDir = c.testDir
  c.delegate(b.id)
  await waitFor(() => a.govView().members.find((m) => m.id === c.id).delegate === b.id, 10000, 'se sabe')
  await c.stop()
  await waitFor(() => !a.peers.has(c.id) && !b.peers.has(c.id), 15000, 'se nota que C se fue')
  a.propose({ s: 'callar', w: f.id, d: 3600000 }) // miembros sin F: A B C D E → hacen falta 3
  await waitFor(() => b.govView().proposals.some((p) => p.s === 'callar'), 10000, 'llega')
  const prop = (n) => n.govView().proposals.find((p) => p.s === 'callar')
  b.vote(prop(b).id, true) // A + B = 2; C lleva un rato ausente: B vota también por él, y llegan a 3
  await waitFor(() => prop(a).status === 'approved', 25000, 'se aprueba por el voto de B por C ausente')
  // otra votación en la que C ya ha vuelto y vota él mismo en contra
  const c2 = await spawn(a.groupKey, { dir: cDir })
  await waitFor(() => c2.peers.has(a.id) && c2.peers.has(b.id), 30000, 'C vuelve')
  d.propose({ s: 'silenciar', w: f.id, d: 0 }) // miembros sin F: A B C D E → hacen falta 3
  await waitFor(() => c2.govView().proposals.some((p) => p.s === 'silenciar'), 15000, 'llega a C')
  const s2 = (n) => n.govView().proposals.find((p) => p.s === 'silenciar')
  c2.vote(s2(c2).id, false) // C está conectado: vota él, y B (su representante) no puede hacerlo por él
  b.vote(s2(b).id, true)
  await waitFor(() => s2(a).no === 1 && s2(a).yes === 2, 15000, 'cuentan D (propone) y B a favor, C en contra')
  await new Promise((r) => setTimeout(r, 2500))
  assert.deepEqual([s2(a).yes, s2(a).no, s2(a).status], [2, 1, 'open'])
  assert.ok(e)
})
