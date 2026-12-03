'use strict'
// La recuperación automática (src/core/recoveryauto.js): QUÉ decide el planificador en cada situación (con nodos y gestor de mentira, para
// controlar quién está conectado y el reloj) y el recorrido de punta a punta con nodos reales (se prepara sola, los amigos guardan sin
// preguntar, el reparto nuevo sustituye al viejo sin dejar la cuenta sin recuperación).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { Vault } = require('../src/core/vault')
const { Recovery } = require('../src/core/recoverymgr')
const { RecoveryAuto, DEFAULTS, tighten } = require('../src/core/recoveryauto')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }
const id = (c) => c.repeat(64)
const MIN = 60_000
const DAY = 24 * 3600_000

// ───────────── Decisiones, con todo de mentira ─────────────

/** Una sala falsa: `present` = los amigos conectados; `members` = los que son miembros (por defecto, los mismos). */
function fake({ present = [], members, owner = null, rooms = ['r1'] } = {}) {
  const clock = { t: 1_000_000_000 }
  const nodes = {}
  for (const r of rooms) nodes[r] = { id: id('0'), stopped: false, _pending: () => false, peers: new Map(), members: new Set() }
  const setPresent = (ids, room = 'r1') => {
    nodes[room].peers = new Map(ids.map((i) => [i, { ready: true, closed: false, limited: false }]))
    nodes[room].members = new Set(members || ids)
  }
  setPresent(present)
  const calls = []
  const mgr = {
    data: { owner, autoAt: 0 }, verified: {},
    _isMember: (node, i) => node.members.has(i),
    touchSeen() {},
    async setup(a) { calls.push(a); this.data.autoAt = clock.t; return {} }
  }
  const auto = new RecoveryAuto({ mgr, getRooms: () => rooms.map((r) => ({ id: r })), getNode: (r) => nodes[r] || null, now: () => clock.t, limits: { SETTLE_MS: 10 * MIN } })
  return { auto, mgr, clock, nodes, calls, setPresent }
}
const cust = (ids, st = 'ok', extra = {}) => ids.map((i, k) => ({ id: i, name: 'x', i: k + 1, st, at: 1, seen: 1_000_000_000, ...extra }))
const ownerOf = (ids, over = {}) => ({ set: 'a'.repeat(32), t: 2, n: ids.length, room: 'r1', at: 1_000_000_000, custodians: cust(ids), ...over })
/** Deja pasar el rato necesario para que cuenten los amigos conectados. */
async function settle(f) { await f.auto.tick(); f.clock.t += 11 * MIN }

test('sin reparto: espera a tener 2 amigos que lleven un rato conectados y entonces lo prepara sola, a nombre de nadie en concreto', async () => {
  const f = fake({ present: [id('a')] })
  assert.equal(await f.auto.tick(), 'wait')
  f.clock.t += 11 * MIN
  assert.equal(await f.auto.tick(), 'wait', 'uno solo no basta')
  f.setPresent([id('a'), id('b')])
  assert.equal(await f.auto.tick(), 'wait', 'el segundo acaba de llegar: aún no cuenta')
  assert.equal(f.calls.length, 0)
  f.clock.t += 11 * MIN
  assert.equal(await f.auto.tick(), 'setup')
  assert.equal(f.calls.length, 1)
  assert.deepEqual([...f.calls[0].custodians].sort(), [id('a'), id('b')])
  assert.equal(f.calls[0].room, 'r1')
  assert.equal(f.calls[0].replace, 'later')
  assert.equal(f.calls[0].auto, true)
})

test('quien se conecta y se desconecta no cuenta: hace falta estar conectado seguido', async () => {
  const f = fake({ present: [id('a'), id('b')] })
  await f.auto.tick()
  f.clock.t += 6 * MIN
  f.setPresent([id('a')]) // b se cae
  await f.auto.tick()
  f.clock.t += 6 * MIN
  f.setPresent([id('a'), id('b')]) // …y vuelve: empieza de cero
  assert.equal(await f.auto.tick(), 'wait')
  f.clock.t += 6 * MIN
  assert.equal(await f.auto.tick(), 'wait')
  f.clock.t += 6 * MIN
  assert.equal(await f.auto.tick(), 'setup')
})

test('con muchos amigos elige hasta 5, primero los que la persona ha verificado y después los que llevan más rato', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id)
  const f = fake({ present: ids.slice(0, 4) })
  await f.auto.tick() // a-d llevan más rato
  f.clock.t += 5 * MIN
  f.setPresent(ids) // e, f, g llegan después
  await f.auto.tick()
  f.clock.t += 11 * MIN
  f.mgr.verified = { [id('g')]: 123 }
  assert.equal(await f.auto.tick(), 'setup')
  assert.equal(f.calls[0].custodians.length, 5)
  assert.equal(f.calls[0].custodians[0], id('g'), 'el verificado va primero')
  assert.deepEqual(f.calls[0].custodians.slice(1), ids.slice(0, 4), 'y después los de siempre')
})

test('desactivada no hace nada; los que no son miembros, tampoco cuentan; la sala sin conexión (pendiente) no cuenta', async () => {
  const f = fake({ present: [id('a'), id('b')] })
  f.auto.enabled = () => false
  await settle(f)
  assert.equal(await f.auto.tick(), 'off')
  assert.equal(f.auto.view().enabled, false)
  assert.equal(f.calls.length, 0)
  f.auto.enabled = () => true
  f.setPresent([id('a'), id('b')])
  f.nodes.r1.members = new Set([id('a')]) // b no es miembro
  assert.equal(await f.auto.tick(), 'wait')
  f.nodes.r1.members = new Set([id('a'), id('b')])
  f.nodes.r1._pending = () => true // aún no me han admitido en la sala
  assert.equal(await f.auto.tick(), 'wait')
  assert.equal(f.calls.length, 0)
})

test('no la prepara sin parar: entre dos preparaciones automáticas pasa el plazo', async () => {
  const f = fake({ present: [id('a'), id('b')] })
  await settle(f)
  assert.equal(await f.auto.tick(), 'setup')
  f.mgr.data.owner = null // (la persona la retiró)
  f.clock.t += 5 * MIN
  assert.equal(await f.auto.tick(), 'wait', 'acaba de hacerse')
  f.clock.t += 61 * MIN
  assert.equal(await f.auto.tick(), 'setup')
  assert.equal(f.calls.length, 2)
})

test('con el reparto sano no toca nada', async () => {
  const f = fake({ present: [id('a'), id('b'), id('c')], owner: ownerOf([id('a'), id('b'), id('c')]) })
  await settle(f)
  assert.equal(await f.auto.tick(), 'ok')
  assert.equal(f.calls.length, 0)
  assert.equal(f.auto.view().state, 'ok')
})

test('un amigo que rechazó se sustituye por otro conectado (los demás se quedan), conservando el reparto hasta que el nuevo esté listo', async () => {
  const o = ownerOf([id('a'), id('b'), id('c')])
  o.custodians[1].st = 'no'
  const f = fake({ present: [id('a'), id('c'), id('d')], owner: o })
  await settle(f)
  assert.equal(await f.auto.tick(), 'repair')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].custodians, [id('a'), id('c'), id('d')])
  assert.equal(f.calls[0].replace, 'later')
})

test('sin nadie nuevo que poner no se cambia nada: con un amigo menos el reparto sigue valiendo', async () => {
  const o = ownerOf([id('a'), id('b'), id('c')])
  o.custodians[1].st = 'no'
  const f = fake({ present: [id('a'), id('c')], owner: o })
  await settle(f)
  assert.equal(await f.auto.tick(), 'repair', 'se nota que hay algo que arreglar…')
  assert.equal(f.calls.length, 0, '…pero no hay con quién')
})

test('un amigo que ya no es miembro, o que lleva 30 días sin aparecer, se sustituye; también el que no contestó en 3 días', async () => {
  for (const caso of ['salió', 'ausente', 'sin contestar']) {
    const o = ownerOf([id('a'), id('b'), id('c')])
    const f = fake({ present: [id('a'), id('c'), id('d')], members: caso === 'salió' ? [id('a'), id('c'), id('d')] : [id('a'), id('b'), id('c'), id('d')], owner: o })
    if (caso === 'ausente') o.custodians[1].seen = f.clock.t - 31 * DAY
    if (caso === 'sin contestar') { o.custodians[1].st = 'wait'; o.at = f.clock.t - 4 * DAY }
    await settle(f)
    await f.auto.tick()
    assert.equal(f.calls.length, 1, caso)
    assert.ok(!f.calls[0].custodians.includes(id('b')), caso + ': b ya no está')
    assert.ok(f.calls[0].custodians.includes(id('d')), caso + ': d lo sustituye')
  }
})

test('con 2 amigos y llegando un tercero se amplía; con 3 no se toca solo por haber más gente', async () => {
  const f = fake({ present: [id('a'), id('b'), id('c')], owner: ownerOf([id('a'), id('b')], { t: 2 }) })
  await settle(f)
  await f.auto.tick()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].custodians, [id('a'), id('b'), id('c')])
  const g = fake({ present: [id('a'), id('b'), id('c'), id('d')], owner: ownerOf([id('a'), id('b'), id('c')]) })
  await settle(g)
  assert.equal(await g.auto.tick(), 'ok')
  assert.equal(g.calls.length, 0)
})

test('lo que la persona eligió a mano en «Avanzado» se respeta aunque un amigo falle', async () => {
  const o = ownerOf([id('a'), id('b')], { manual: true })
  o.custodians[0].st = 'no'
  const f = fake({ present: [id('a'), id('b'), id('c'), id('d')], owner: o })
  await settle(f)
  assert.equal(await f.auto.tick(), 'manual')
  assert.equal(f.calls.length, 0)
})

test('si se pierde la sala por la que se repartió, se pasa a otra donde estén los mismos amigos', async () => {
  const f = fake({ present: [], rooms: ['r1', 'r2'], owner: ownerOf([id('a'), id('b')]) })
  f.nodes.r1._pending = () => true // ya no estoy en r1
  f.setPresent([id('a'), id('b'), id('c')], 'r2')
  await settle(f)
  await f.auto.tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].room, 'r2')
  assert.deepEqual([...f.calls[0].custodians].sort(), [id('a'), id('b'), id('c')])
})

test('un fallo al preparar no tumba nada: se anota y se reintenta en el siguiente turno', async () => {
  const f = fake({ present: [id('a'), id('b')] })
  let falla = true
  f.mgr.setup = async (a) => { if (falla) throw new Error('la red se cayó'); f.calls.push(a) }
  await settle(f)
  assert.equal(await f.auto.tick(), 'error')
  assert.match(f.auto.view().error, /la red se cayó/)
  falla = false
  assert.equal(await f.auto.tick(), 'setup')
})

test('dos vueltas a la vez no se pisan', async () => {
  const f = fake({ present: [id('a'), id('b')] })
  await settle(f)
  let soltar
  f.mgr.setup = (a) => new Promise((r) => { soltar = () => { f.calls.push(a); r({}) } })
  const una = f.auto.tick()
  assert.equal(await f.auto.tick(), 'busy')
  soltar()
  assert.equal(await una, 'setup')
  assert.equal(f.calls.length, 1)
})

test('los plazos solo se pueden acortar', () => {
  const t = tighten(DEFAULTS, { SETTLE_MS: 50, GAP_MS: 10 ** 12, TICK_MS: -1, GONE_MS: 'x', TARGET_N: 99 })
  assert.equal(t.SETTLE_MS, 50)
  assert.equal(t.GAP_MS, DEFAULTS.GAP_MS)
  assert.equal(t.TICK_MS, DEFAULTS.TICK_MS)
  assert.equal(t.GONE_MS, DEFAULTS.GONE_MS)
  assert.equal(t.TARGET_N, DEFAULTS.TARGET_N, 'las cantidades no se tocan')
})

// ───────────── De punta a punta, con nodos reales ─────────────

let testnet
let key
const nodes = []
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-reca-'))

async function equipo(name) {
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const n = new ChatNode({ dir, groupKey: key, dht: testnet.createNode(), vault, rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
  await n.start()
  n.setName(name)
  const list = [{ id: 'r1', key, name: 'Sala', epoch: 0 }]
  const mgr = new Recovery({ dir: n.identityDir, identityDir: n.identityDir, vault, getRooms: () => list, getNode: () => n })
  const ctx = { node: n, room: 'r1' }
  n.on('rcv', (from, d) => mgr.onMessage(ctx, from, d))
  n.on('peer-joined', (i) => mgr.peerJoined(ctx, i))
  n.mgr = mgr; n.vault = vault; n.offers = []; n.kept = []
  mgr.on('offer', (o) => n.offers.push(o))
  mgr.on('kept', (o) => n.kept.push(o))
  nodes.push(n)
  return n
}
const mesh = () => nodes.every((n) => nodes.every((m) => m === n || n.peers.has(m.id)))
async function sala(k) {
  const names = ['Ana', 'Beto', 'Carla', 'Dani', 'Eva']
  const out = []
  for (let i = 0; i < k; i++) out.push(await equipo(names[i]))
  await waitFor(mesh, 60000, 'malla completa')
  return out
}

test.before(async () => { testnet = await createTestnet(3); key = crypto.randomBytes(32).toString('hex') })
test.afterEach(async () => { for (const n of nodes.splice(0)) await n.stop().catch(() => {}) })
test.after(async () => { await testnet.destroy() })

test('de punta a punta: la cuenta se reparte sola y los amigos guardan su parte sin que nadie pulse nada', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  for (const c of [beto, carla, dani]) c.mgr.autoKeep = () => true
  const auto = new RecoveryAuto({ mgr: ana.mgr, getRooms: () => [{ id: 'r1' }], getNode: () => ana, limits: { SETTLE_MS: 0 } })
  assert.equal(await auto.tick(), 'setup')
  await waitFor(() => ana.mgr.ownerView()?.ready, 20000, 'todos guardan su parte')
  const v = ana.mgr.ownerView()
  assert.deepEqual([v.n, v.t, v.usable, v.manual], [3, 2, true, false])
  for (const c of [beto, carla, dani]) {
    assert.equal(c.offers.length, 0, c.identity.name + ' no recibió ninguna petición que contestar')
    assert.equal(c.kept.length, 1, c.identity.name + ' guardó sola la parte')
    assert.equal(c.mgr.custodyView().items.length, 1)
    assert.equal(c.mgr.custodyView().pending.length, 0)
  }
  assert.equal(await auto.tick(), 'ok', 'y el siguiente turno no cambia nada')
  assert.equal(auto.view().state, 'ok')
  // lo guardado sigue cifrado en disco
  const raw = fs.readFileSync(path.join(beto.identityDir, 'recovery.json'), 'latin1')
  assert.ok(!raw.includes(beto.mgr.data.custody[0].share))
})

test('sin «guardar solo» el amigo recibe la petición de siempre (a mano) y nada se guarda hasta que acepta', async () => {
  const [ana, beto, carla] = await sala(3)
  carla.mgr.autoKeep = () => true // Beto no
  const auto = new RecoveryAuto({ mgr: ana.mgr, getRooms: () => [{ id: 'r1' }], getNode: () => ana, limits: { SETTLE_MS: 0 } })
  await auto.tick()
  await waitFor(() => beto.offers.length === 1 && carla.kept.length === 1, 15000, 'cada uno a lo suyo')
  assert.equal(beto.mgr.custodyView().items.length, 0)
  assert.equal(ana.mgr.ownerView().ready, false)
  assert.equal(ana.mgr.ownerView().okN, 1)
  assert.equal(beto.mgr.accept(ana.id, ana.mgr.ownerView().set), true)
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'queda lista')
})

test('el reparto nuevo sustituye al viejo sin dejar nunca la cuenta sin recuperación, y al completarse el viejo se borra', async () => {
  const [ana, beto, carla, dani, eva] = await sala(5)
  for (const c of [beto, carla, dani, eva]) c.mgr.autoKeep = () => true
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id], auto: true, replace: 'later' })
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'primer reparto listo')
  const viejo = ana.mgr.ownerView().set
  // Beto no puede recibir el reparto nuevo (está sin conexión con Ana ahora mismo): el viejo tiene que seguir vivo
  await ana.mgr.setup({ room: 'r1', custodians: [carla.id, dani.id, eva.id], auto: true, replace: 'later' })
  const nuevo = ana.mgr.ownerView().set
  assert.notEqual(nuevo, viejo)
  assert.equal(ana.mgr.ownerView().replacing, true)
  assert.deepEqual(ana.mgr.data.old.ids.sort(), [beto.id, carla.id].sort())
  assert.equal(ana.mgr.data.owner.set, nuevo)
  // al poco, todos guardan el nuevo y el viejo se retira de quienes lo tenían
  await waitFor(() => ana.mgr.ownerView().ready, 20000, 'reparto nuevo listo')
  assert.equal(ana.mgr.data.old, null)
  assert.equal(ana.mgr.ownerView().replacing, false)
  await waitFor(() => beto.mgr.custodyView().items.length === 0, 15000, 'Beto borra la parte vieja')
  await waitFor(() => carla.mgr.custodyView().items.length === 1 && carla.mgr.custodyView().items[0].set === nuevo, 15000, 'Carla se queda solo con la nueva')
  assert.equal(dani.mgr.custodyView().items[0].set, nuevo)
  await waitFor(() => ana.mgr.data.pendingDel.length === 0, 20000, 'todos confirman que lo borraron (dack)') // la confirmación llega después de borrar
  assert.equal(ana.mgr.data.pendingDel.length, 0, 'todos confirmaron que lo borraron')
})

test('mientras el reparto nuevo no está completo, el viejo sigue en pie', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  for (const c of [beto, carla]) c.mgr.autoKeep = () => true
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id], auto: true, replace: 'later' })
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'primer reparto listo')
  const viejo = ana.mgr.ownerView().set
  // Dani no guarda solo: el reparto nuevo se queda esperando a que acepte
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id], auto: true, replace: 'later' })
  await waitFor(() => dani.offers.length === 1 && ana.mgr.ownerView().okN === 2, 15000, 'Dani aún no contesta')
  assert.equal(ana.mgr.ownerView().ready, false)
  assert.equal(ana.mgr.ownerView().usable, true, 'ya se podría recuperar con las dos partes nuevas')
  assert.equal(ana.mgr.data.old?.set, viejo, 'el reparto viejo sigue conservado')
  assert.ok(beto.mgr.custodyView().items.some((x) => x.set === viejo), 'y Beto aún guarda su parte vieja')
  assert.equal(dani.mgr.accept(ana.id, ana.mgr.ownerView().set), true)
  await waitFor(() => ana.mgr.ownerView().ready && ana.mgr.data.old === null, 15000, 'completo: se retira el viejo')
  await waitFor(() => beto.mgr.custodyView().items.every((x) => x.set !== viejo), 15000, 'Beto borra la vieja')
})

test('un reparto a mano retira el anterior de inmediato y queda marcado como «manual»; dejar de usarla retira también el que estaba por reemplazar', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  for (const c of [beto, carla, dani]) c.mgr.autoKeep = () => true
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id], auto: true, replace: 'later' })
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'listo')
  await ana.mgr.setup({ room: 'r1', custodians: [carla.id, dani.id], verified: {} }) // a mano
  assert.equal(ana.mgr.data.old, null)
  assert.equal(ana.mgr.ownerView().manual, true)
  await waitFor(() => beto.mgr.custodyView().items.length === 0, 15000, 'Beto borra la suya al momento')
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'listo')
  // reparto automático por encima y se deja de usar a medias: no queda nada en ningún sitio
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id], auto: true, replace: 'later' })
  assert.ok(ana.mgr.data.old)
  await ana.mgr.revoke()
  assert.equal(ana.mgr.data.old, null)
  assert.equal(ana.mgr.ownerView(), null)
  for (const c of [beto, carla, dani]) await waitFor(() => c.mgr.custodyView().items.length === 0, 15000, c.identity.name + ' no guarda nada')
})

test('«old» y la hora de la última preparación automática sobreviven a un reinicio', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  for (const c of [beto, carla, dani]) c.mgr.autoKeep = () => true
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id], auto: true, replace: 'later' })
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'listo')
  await ana.mgr.setup({ room: 'r1', custodians: [carla.id, dani.id], auto: true, replace: 'later' })
  assert.ok(ana.mgr.data.old)
  const otra = new Recovery({ dir: ana.identityDir, identityDir: ana.identityDir, vault: ana.vault, getRooms: () => [], getNode: () => ana })
  assert.deepEqual(otra.data.old.ids.sort(), [beto.id, carla.id].sort())
  assert.ok(otra.data.autoAt > 0)
  assert.equal(otra.ownerView().manual, false)
})
