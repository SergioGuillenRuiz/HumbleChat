'use strict'
// Alojamiento rotativo con nodos REALES (Hyperswarm sobre una DHT local): el cableado de node.js (mensajes `wr`, tramas binarias de tipo 3 que
// reparte `node.rot` antes que el envío directo, altas y bajas de conexión) y el mundo viajando de verdad de una carpeta a otra.
// La lógica del turno y del transporte, con nodos simulados: test/hostlease.test.js y test/hostrot.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { RotHub, Rotation, LIM } = require('../src/core/hostrot')
const W = require('../src/core/worldsync')
const { cmpVer } = require('../src/core/hostlease')

const SID = 'cd34ef567890ab12cd34ef567890ab12'
const FAST_LEASE = { leaseMs: 3000, turnMs: 500, claimMs: 400, beatMs: 500, graceMs: 300 }
const FAST = { TICK_MS: 50, SNAP_MS: 800, STALL_MS: 6000, RETRY_MS: 400, COOLDOWN_MS: 500, PASS_COOL_MS: 2000, DRAIN_MS: 4000, GRANT_MS: 30_000 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-rotnode-'))
const put = (root, rel, data) => { const p = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data) }
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')))
async function until(fn, ms = 20_000, what = 'condición') {
  const t0 = Date.now()
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('se acabó el tiempo esperando: ' + what + '\n' + diag())
    await sleep(40)
  }
}

let testnet
let nodes = []
const dirs = []
const diag = () => nodes.map((n) => { const s = n.rot.sessions.get(SID)?.status(); return s ? `  [${n.n}] mode=${s.mode} srv=${n.local.st} holder=${s.holder?.slice(0, 6)} ver=${s.ver.gen}.${s.ver.seq} sync=${s.sync?.state || '-'} note=${s.note || '-'}` : `  [${n.n}] sin sesión` }).join('\n')

function fakeLocal(root, game) {
  const saved = {}
  const l = {
    root, game, launchRel: 'start.sh', saved, calls: [], backups: [], st: 'stopped',
    status() { return l.st },
    async start() { l.calls.push('start'); l.st = 'starting'; setTimeout(() => { if (l.st === 'starting') l.st = 'running' }, 80) },
    async stop() { l.calls.push('stop'); l.st = 'stopping'; await sleep(40); l.st = 'stopped' },
    async hot(fn) { return fn() },
    async backup(why) { l.backups.push(why) },
    load() { return { ...saved } },
    save(p) { Object.assign(saved, p) }
  }
  return l
}

test.before(async () => {
  testnet = await createTestnet(3)
  const key = crypto.randomBytes(32).toString('hex')
  for (let i = 0; i < 3; i++) {
    const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
    n.n = i
    await n.start()
    n.rot.stop(); n.rot = new RotHub(n, { limits: FAST }) // plazos de prueba (la aplicación los lee de HUMBLECHAT_ROT_LIMITS)
    const root = tmp(); dirs.push(root)
    put(root, 'start.sh', '#!/bin/sh\necho ' + i + '\n')
    if (i === 0) { put(root, 'serverconfig.txt', 'maxplayers=8\nport=7777\n'); put(root, 'Worlds/Mundo.wld', crypto.randomBytes(120_000)) }
    n.local = fakeLocal(root, 'terraria')
    n.session = new Rotation(n.rot, { sid: SID, origin: i === 0, game: 'terraria', name: 'Mundo de prueba', local: n.local, lease: FAST_LEASE })
    nodes.push(n)
  }
  await until(() => nodes.every((n) => nodes.every((m) => m === n || n.peers.has(m.id))), 40_000, 'malla completa')
  for (const n of nodes) n.session.start()
})
test.after(async () => {
  for (const n of nodes) { try { n.session.stop() } catch {}; await n.stop().catch(() => {}) }
  await testnet.destroy()
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

const hosts = () => nodes.filter((n) => n.local.st === 'running' || n.local.st === 'starting')
const manifestOf = (n) => W.buildManifest(n.local.root, 'terraria', { launchRel: 'start.sh' })

test('el mundo llega de verdad por la red a los candidatos, idéntico, y su programa no se toca', async () => {
  await until(() => nodes.slice(1).every((n) => n.session.ver.gen >= 1 && !n.session.sx), 40_000, 'copias recibidas')
  const want = (await manifestOf(nodes[0])).wv
  for (const n of nodes.slice(1)) {
    assert.equal((await manifestOf(n)).wv, want, `persona ${n.n}: el mundo es idéntico`)
    assert.equal(read(n.local.root, 'start.sh').toString(), `#!/bin/sh\necho ${n.n}\n`, 'el programa de cada uno queda como estaba')
  }
})

test('solo uno lo aloja y los demás saben quién', async () => {
  const h = await until(() => hosts().length === 1 && hosts()[0].local.st === 'running' && hosts()[0], 30_000, 'un titular')
  await sleep(1500)
  assert.equal(hosts().length, 1)
  for (const n of nodes) if (n !== h) assert.equal(n.session.lease.holder, h.id)
})

test('pasar el turno: el siguiente arranca con lo último que hizo el titular', async () => {
  const h = hosts()[0]
  await until(() => nodes.every((n) => cmpVer(n.session.ver, h.session.ver) === 0 && !n.session.sx), 30_000, 'copias al día')
  put(h.local.root, 'Worlds/Ultimo.wld', Buffer.from('lo último antes de irme'))
  await h.session.relinquish({ pass: true })
  const next = await until(() => nodes.find((n) => n !== h && n.local.st === 'running'), 40_000, 'el siguiente')
  assert.equal(read(next.local.root, 'Worlds/Ultimo.wld').toString(), 'lo último antes de irme')
  assert.equal(nodes.filter((n) => n.local.st === 'running').length, 1)
})

test('un mensaje wr que pasa del tope ni se mira; uno inválido o de quien no es titular no cambia nada', async () => {
  const h = await until(() => nodes.find((n) => n.session.lease.mode === 'holding' && n.local.st === 'running'), 30_000, 'un titular')
  const [s, r] = nodes.filter((n) => n !== h) // quien manda y quien recibe: ninguno es el titular
  const ps = s.peers.get(r.id)
  const seen = []
  const orig = r.rot.onMessage.bind(r.rot)
  r.rot.onMessage = (peer, d) => { if (peer.id === s.id) seen.push(d.k); return orig(peer, d) } // solo lo que llega de `s` (los latidos del titular no cuentan)
  try {
    const before = r.session.status()
    ps.send({ t: 'wr', d: { k: 'req', sid: SID, relleno: 'x'.repeat(LIM.MSG_MAX + 10) } }) // pasa de MSG_MAX: el nodo ni lo entrega
    ps.send({ t: 'wr', d: { k: 'beat', sid: SID, gen: -5, ver: 'no', up: 'sí' } }) // llega, pero el esquema lo rechaza
    ps.send({ t: 'wr', d: { k: 'rel', sid: SID, gen: 999999, pass: true } }) // una liberación de quien no es el titular
    await sleep(700)
    assert.ok(!seen.includes('req'), 'el mensaje enorme no llegó a la rotación')
    assert.ok(seen.includes('beat') && seen.includes('rel'), 'los otros dos sí llegaron (y se tiraron dentro)')
    const after = r.session.status()
    assert.equal(after.gen, before.gen, 'no se movió la generación')
    assert.equal(after.holder, before.holder, 'no cambió el titular')
    assert.equal(h.local.st, 'running', 'el titular sigue alojando')
  } finally { r.rot.onMessage = orig }
})
