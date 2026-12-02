'use strict'
// Compartir un puerto en una sala CON votaciones: «toda la sala» incluye a quien entra después, y quien es expulsado por votación pierde
// al momento lo que tenía abierto (sin esperar a nada) y no recibe ninguna oferta más.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-pgov-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 20000, what = 'condición') { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(50) } throw new Error('timeout esperando: ' + what) }
const GOV = { cfg: { TURN_MS: 400 }, tickMs: 300, constituteMs: 600, offlineMs: 1500 }
let testnet
const nodes = []
const servers = []
const socks = new Set()
async function spawn(key, o = {}) {
  const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 2000, maxMs: 4000, connectedMs: 60000 }, gov: GOV, ...o })
  n.ports.consent = async () => true
  await n.start()
  nodes.push(n)
  return n
}
const role = (n) => n.govView().me.role
const connected = (...ns) => ns.every((n) => ns.filter((m) => m !== n).every((m) => n.peers.has(m.id)))
const entryOf = (n, who) => n.govView().proposals.find((p) => p.s === 'admitir' && p.w === who.id)
async function admitir(out, n) {
  await waitFor(() => out.every((x) => entryOf(x, n)), 60000, 'llega la petición de entrada')
  const id = entryOf(out[0], n).id
  for (const m of out) { try { m.vote(id, true) } catch { /* ya aprobada */ } }
  await waitFor(() => [...out, n].every((x) => role(x) === 'miembro'), 30000, 'queda admitido')
}

test.before(async () => { testnet = await createTestnet(3) })
test.after(async () => {
  for (const s of socks) s.destroy()
  for (const s of servers) s.close()
  for (const n of nodes) await n.stop().catch(() => {})
  await testnet.destroy()
})

test('sala con votaciones: «toda la sala» llega también a quien entra después; el expulsado pierde el túnel al instante y no recibe más ofertas', async () => {
  const K = crypto.randomBytes(32).toString('hex')
  const a = await spawn(K, { founder: true })
  const members = [a]
  for (let i = 0; i < 3; i++) { const n = await spawn(K, { joining: true }); await admitir(members, n); members.push(n) }
  const [, b, c, d] = members
  await waitFor(() => connected(...members), 60000, 'malla completa')
  // un servicio de eco en el equipo de A
  const svc = net.createServer((s) => { socks.add(s); s.pipe(s) })
  servers.push(svc)
  await new Promise((r) => svc.listen(0, '127.0.0.1', r))
  const [share] = await a.ports.create({ port: svc.address().port, all: true, name: 'Sala entera' })
  await waitFor(() => [b, c, d].every((n) => n.ports.offers.size === 1), 20000, 'los tres miembros reciben la oferta')
  // D la usa
  const { port } = await d.ports.use(a.id, share.id)
  const s = net.connect({ host: '127.0.0.1', port })
  socks.add(s)
  await new Promise((r) => s.once('connect', r))
  s.write('hola')
  await new Promise((r) => s.once('data', r))
  assert.equal(a.ports.hosted.size, 1)
  // entra otro miembro por votación: también recibe lo compartido con «toda la sala»
  const e = await spawn(K, { joining: true })
  assert.equal(e.ports.offers.size, 0, 'quien aún no es miembro no recibe nada')
  await admitir(members, e)
  members.push(e)
  await waitFor(() => e.ports.offers.size === 1, 40000, 'E (admitido después) recibe la oferta')
  // se vota expulsar a D, que tiene un túnel abierto
  a.propose({ s: 'echar', w: d.id })
  await waitFor(() => [b, c, e].every((n) => n.govView().proposals.some((p) => p.s === 'echar')), 15000, 'llega la propuesta')
  const id = a.govView().proposals.find((p) => p.s === 'echar').id
  for (const m of [b, c, e]) m.vote(id, true)
  await waitFor(() => a.govView().proposals.find((p) => p.id === id).status === 'approved', 20000, 'aprobada')
  // al instante: el canal de D se cierra en el anfitrión y la conexión local de D se corta
  await waitFor(() => [...a.ports.hosted.values()].every((ch) => ch.peerId !== d.id), 10000, 'el canal de D se corta en el anfitrión')
  await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('la conexión local de D no se cortó')), 15000); const done = () => { clearTimeout(t); resolve() }; if (s.destroyed) return done(); s.once('close', done); s.once('end', done); s.once('error', done) })
  assert.equal(a.ports._allowed(share && a.ports.shares.get(share.id), { id: d.id, ready: true, limited: false, closed: false, ending: false }), false, 'D ya no está permitido por ninguna vía')
  // y tras el cambio de llave, los que se quedan siguen recibiendo la oferta, y D (con la llave antigua) no
  await waitFor(() => [a, b, c, e].every((n) => n.epoch === 1), 40000, 'cambio de llave')
  await waitFor(() => connected(a, b, c, e), 40000, 'los que se quedan se reencuentran')
  await waitFor(() => [b, c, e].every((n) => [...n.ports.offers.values()].some((o) => !o.down)), 30000, 'siguen teniendo la oferta')
  assert.equal([...d.ports.offers.values()].some((o) => !o.down) && d.peers.has(a.id), false, 'D no sigue conectado ni con oferta viva')
})
