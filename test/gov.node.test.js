'use strict'
// Gobierno de la sala con nodos reales sobre una DHT local: constitución, entrar por votación, callar, representantes (solo por
// quien está ausente), expulsar, cambio de llave y que quien estuvo ausente la reciba al volver.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { sign } = require('../src/core/sign')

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
    const n = await spawn(K) // llega con el código de la sala y nada más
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

test('una sala nueva se constituye sola; quien llega con el código pide entrar solo y NO ve ni escribe nada hasta que la mayoría de los miembros lo vota', async () => {
  const { K, nodes: [a, b, c] } = await sala(3)
  a.send('general', 'secreto del grupo')
  a.createChannel('text', 'reservado')
  await waitFor(() => texts(c).includes('secreto del grupo'), 10000, 'lo ven los miembros')
  for (const n of [a, b, c]) {
    const v = n.govView()
    assert.equal(v.governed, true)
    assert.equal(v.members.length, 3)
    assert.equal(v.voters, 3)
    assert.equal(v.entering, false)
  }
  // un cuarto llega con el código: no entra solo, pide entrar
  const d = await spawn(K)
  await waitFor(() => [a, b, c].every((n) => entryOf(n, d)), 30000, 'la petición llega a los miembros')
  assert.equal(role(d), 'pendiente')
  assert.equal(d.govView().entering, true)
  const p = entryOf(a, d)
  assert.deepEqual([p.need, p.total, p.yes, p.canVote], [2, 3, 0, true], 'más de la mitad de 3 miembros; quien pide entrar no cuenta a favor')
  assert.equal(p.name, d.name, 'los miembros saben cómo se llama: es lo único que saben de él')
  assert.throws(() => d.vote(p.id, true), /no puedes votar/, 'ni vota en su propia admisión')
  assert.throws(() => d.propose({ s: 'callar', w: a.id, d: 3600000 }), /Solo pueden proponer/)

  // NO ve nada de la sala: ni mensajes, ni canales, ni gente, ni presencia
  await new Promise((r) => setTimeout(r, 2500))
  const ajenos = [...d.store.events.values()].filter((e) => e.t !== 'gov' && e.a !== d.id)
  assert.deepEqual(ajenos.map((e) => e.t), [], 'no ha recibido ningún evento de la sala, solo el gobierno')
  assert.deepEqual(d.history('general'), [])
  assert.deepEqual(d.search('secreto'), [])
  assert.deepEqual([d.snapshot().channels, d.snapshot().members], [[], []], 'ni canales ni lista de miembros')
  assert.ok(d.all.size > 0, 'está conectado a los miembros')
  assert.ok(![...d.all].some((x) => x.voice || x.name || x.app), 'ni cómo se llaman ni quién está en una llamada: el saludo que recibe no lo trae')

  // NO escribe nada: su aplicación se lo impide...
  assert.throws(() => d.send('general', 'hola'), /Aún no te han admitido/)
  assert.throws(() => d.dm(a.id, 'hola'), /Aún no te han admitido/)
  assert.throws(() => d.createChannel('text', 'colado'), /Aún no te han admitido/)
  // ...y aunque una aplicación modificada lo intentase, los miembros no lo aceptan
  const ev = { a: d.id, n: d.store.nextN(d.id), ts: Date.now(), t: 'msg', ch: 'general', text: 'intruso' }
  ev.sig = sign(d.identity.keyPair.secretKey, d._canonical(ev))
  for (const peer of d.all) peer.send({ t: 'ev', e: ev })
  await new Promise((r) => setTimeout(r, 2000))
  for (const n of [a, b, c]) {
    assert.ok(!texts(n).includes('intruso'), 'un miembro no acepta mensajes de quien no lo es')
    assert.ok(!n.peers.has(d.id), 'para los miembros no es un amigo conectado')
  }

  a.vote(p.id, true)
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(role(d), 'pendiente', 'uno de tres no es más de la mitad')
  assert.deepEqual([...d.store.events.values()].filter((e) => e.t === 'msg'), [], 'sigue sin ver nada')
  b.vote(p.id, true)
  // al ser admitido, la misma conexión se abre del todo y recibe lo que ya había
  await waitFor(() => [a, b, c, d].every((n) => n.govView().members.length === 4), 20000, 'entra en todos')
  assert.equal(role(d), 'miembro')
  assert.equal(d.govView().entering, false)
  await waitFor(() => texts(d).includes('secreto del grupo'), 30000, 'ya ve lo que había')
  await waitFor(() => d.store.channels().some((x) => x.name === 'reservado'), 15000, 'y los canales')
  d.send('general', 'ya estoy dentro')
  await waitFor(() => texts(a).includes('ya estoy dentro'), 15000, 'y ya escribe')
  assert.ok(a.peers.has(d.id), 'ya es un amigo conectado más')
  assert.doesNotThrow(() => d.propose({ s: 'callar', w: a.id, d: 3600000 }))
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

test('expulsar: se vota, se corta al expulsado, la llave cambia sola y quien estaba ausente la recibe al volver', async () => {
  const { K, nodes: [a, b, c, d, e] } = await sala(5)
  const cDir = c.testDir
  await c.stop() // C se va y no verá la votación
  await waitFor(() => !a.peers.has(c.id), 15000, 'se nota que C se fue')
  assert.equal(a.groupKey, K)
  a.propose({ s: 'echar', w: e.id }) // miembros sin E: A B C D → 3; C está ausente
  await waitFor(() => [b, d].every((n) => n.govView().proposals.some((p) => p.s === 'echar')), 10000, 'llega')
  const prop = (n) => n.govView().proposals.find((p) => p.s === 'echar')
  const id = prop(a).id
  b.vote(id, true)
  assert.equal(prop(a).status, 'open', 'dos de cuatro no es más de la mitad')
  d.vote(id, true)
  await waitFor(() => prop(a).status === 'approved', 10000, 'aprobada')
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
  assert.ok(!a.govView().members.find((m) => m.id === e.id), 'E ya no figura entre los miembros')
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
  assert.equal(role(c2), 'miembro', 'C sigue siendo miembro: no pide entrar otra vez')
  // E intenta volver con la llave antigua: se le cierra y no vuelve a pedir entrar
  const e2 = await spawn(K, { dir: e.testDir })
  await new Promise((r) => setTimeout(r, 6000))
  assert.equal(e2.peers.size, 0, 'el expulsado no vuelve a entrar')
  assert.equal(e2.groupKey, K)
})

test('quien aún espera entrar no recibe la llave nueva si se renueva: tiene que volver a pedirla', async () => {
  const { K, nodes: [a, b, c] } = await sala(3)
  const w = await spawn(K) // llega con el código y queda pendiente
  await waitFor(() => [a, b, c].every((n) => entryOf(n, w)), 30000, 'W pide entrar y lo ven todos')
  assert.equal(role(w), 'pendiente')
  a.propose({ s: 'llave' })
  await waitFor(() => b.govView().proposals.some((p) => p.s === 'llave'), 10000, 'llega')
  const prop = (n) => n.govView().proposals.find((p) => p.s === 'llave')
  assert.equal(prop(a).need, 2, 'miembros: A B C → hacen falta 2')
  b.vote(prop(b).id, true)
  await waitFor(() => [a, b, c].every((n) => n.epoch === 1), 30000, 'los miembros cambian de llave')
  await new Promise((r) => setTimeout(r, 2500))
  assert.ok(!a.peers.has(w.id), 'W queda fuera')
  assert.equal(w.groupKey, K)
  assert.equal(w.epoch, 0)
  assert.deepEqual([...w.store.events.values()].filter((e) => e.t !== 'gov' && e.a !== w.id), [], 'ni la llave nueva ni nada de la sala')
})

test('en una sala de dos nadie puede sancionar al otro', async () => {
  const { nodes: [a, b] } = await sala(2)
  assert.throws(() => a.propose({ s: 'echar', w: b.id }), /al menos dos miembros/)
})
