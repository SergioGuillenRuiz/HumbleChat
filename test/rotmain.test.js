'use strict'
// Alojamiento rotativo de servidores de juego, de punta a punta en el proceso principal (sin pantalla): `createGameMain` de cada «persona» con su
// GameHost real, el servidor falso (procesos y puertos de verdad), ventanas de confirmación de mentira y NODOS REALES (Hyperswarm sobre una DHT
// local). Comprueba lo que importa: nada pasa sin la confirmación de la persona, el mundo viaja de una carpeta a otra, se enciende quien tiene
// el turno, el servidor se abre a la sala solo mientras lo aloja y ninguna orden de la interfaz puede dar permisos ni tocar lo que no es suyo.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const createTestnet = require('hyperdht/testnet')

process.env.HUMBLECHAT_ROT_LIMITS = JSON.stringify({ TICK_MS: 100, SNAP_MS: 1500, STALL_MS: 8000, RETRY_MS: 500, COOLDOWN_MS: 600, PASS_COOL_MS: 2500, DRAIN_MS: 4000, GRANT_MS: 30_000 })
const { ChatNode } = require('../src/core/node')
const { createGameMain } = require('../src/main/gamemain')

const LEASE = { leaseMs: 4000, turnMs: 600, claimMs: 500, beatMs: 600, graceMs: 400 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 30_000, what = 'condición') {
  const t0 = Date.now()
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what + '\n' + diag())
    await sleep(60)
  }
}
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const exe = process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'
const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8')

/** Una carpeta de Terraria: el programa (falso) y, si hay `world`, el mundo. */
function terrariaFolder(world) {
  const dir = tmp('hc-rm-ter-')
  fs.writeFileSync(path.join(dir, exe), 'no es el juego de verdad', { mode: 0o755 })
  if (world) { fs.mkdirSync(path.join(dir, 'Worlds')); for (const [k, v] of Object.entries(world)) fs.writeFileSync(path.join(dir, 'Worlds', k), v) }
  return dir
}

let testnet
const P = {} // ana, beto, carla
const cleanup = []
let diag = () => ''

async function persona(name, folder) {
  const key = P.key
  const node = new ChatNode({ dir: tmp('hc-rm-node-'), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
  node.on('status', () => {})
  await node.start()
  const room = { id: 'sala1', name: 'Los de siempre' }
  const asked = []
  const handlers = {}
  const sent = []
  const ctl = { answer: true, folder }
  const env = { ...process.env, HUMBLECHAT_FAKE_GAME: '1', HUMBLECHAT_FAKE_GAME_BOOT_MS: '300', HUMBLECHAT_GAMES_LIMITS: JSON.stringify({ START_MS: 10_000, STOP_MS: 4000, KILL_MS: 1500, POLL_MS: 250, rotLease: LEASE }) }
  const dataDir = tmp('hc-rm-data-')
  Object.defineProperty(env, 'HUMBLECHAT_GS_PICK_DIR', { enumerable: true, get: () => ctl.folder })
  const g = createGameMain({
    electron: { shell: { openPath: async () => '' }, dialog: null },
    consent: { ask: async (spec) => { asked.push(spec); return { ok: typeof ctl.answer === 'function' ? ctl.answer(spec) : ctl.answer, checked: false } } },
    dataDir, env, getEntries: () => [{ room, node }], getRoomId: () => room.id, send: (t, m) => sent.push([t, m]), log: () => {}
  })
  g.register((n, fn) => { handlers[n] = async (...a) => fn({}, ...a) })
  const me = { name, node, g, h: handlers, asked, sent, ctl, dataDir, state: () => handlers['gs:state']() }
  cleanup.push(async () => { await g.shutdown().catch(() => {}); await node.stop().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }) })
  return me
}

test.before(async () => {
  testnet = await createTestnet(3)
  P.key = crypto.randomBytes(32).toString('hex')
  P.ana = await persona('Ana', terrariaFolder({ 'Casa.wld': 'el mundo de Ana, v1' }))
  P.beto = await persona('Beto', terrariaFolder())
  P.carla = await persona('Carla', terrariaFolder())
  const all = [P.ana, P.beto, P.carla]
  await until(() => all.every((a) => all.every((b) => a === b || a.node.peers.has(b.node.id))), 40_000, 'malla completa')
  diag = () => all.map((p) => `  [${p.name}] ${JSON.stringify(p.g.host.list().map((v) => ({ n: v.name, st: v.status, rot: v.rot, rs: (() => { const x = p.g.rot.status(v.id); return x && { m: x.mode, h: x.holderName, s: x.sync?.state, n: x.note, ver: x.ver, best: x.best, canHost: x.canHost, why: x.why, nocopy: x.nocopy, cands: x.cands.length, man: p.g.rot.get(v.id)?.serving?.manifest?.files.length, size: x.size, st: x.status } })(), ls: fs.existsSync(path.join(p.g.host.get(v.id).dir, 'Worlds')) ? fs.readdirSync(path.join(p.g.host.get(v.id).dir, 'Worlds')) : [] })))}`).join('\n')
})
test.after(async () => { for (const f of cleanup.reverse()) await f(); await testnet.destroy() })

const mine = (p, name) => p.g.host.list().find((v) => v.name === name)
const hostingNow = () => [P.ana, P.beto, P.carla].filter((p) => p.g.host.list().some((v) => v.rot?.on && ['running', 'starting'].includes(v.status)))

test('activar el alojamiento por turnos pide confirmación y, sin ella, no pasa nada', async () => {
  const a = P.ana
  const port = await freePort()
  const view = await a.h['gs:pick']()
  const v = await a.h['gs:create']({ pick: view.pick, cand: 0, name: 'Mundo de Ana', port, share: false })
  assert.equal(v.game, 'terraria')
  await until(() => a.g.host.view(v.id).status === 'running', 20_000, 'su servidor encendido')
  // con el servidor encendido no se puede activar: hay que apagarlo antes (luego se enciende solo, por turnos)
  await assert.rejects(a.h['gs:rotEnable'](v.id), /Apaga primero el servidor/)
  await a.h['gs:stop'](v.id)
  await until(() => a.g.host.view(v.id).status === 'stopped', 20_000, 'apagado')
  // la persona dice que no: el servidor sigue como estaba
  a.ctl.answer = false
  await assert.rejects(a.h['gs:rotEnable'](v.id), /Cancelado/)
  assert.equal(a.g.host.get(v.id).rot ?? null, null)
  assert.equal(a.g.host.get(v.id).consented, false, 'abrirlo a la sala sigue sin estar confirmado')
  // la persona dice que sí
  a.ctl.answer = true
  const asked = a.asked.length
  const r = await a.h['gs:rotEnable'](v.id)
  assert.equal(a.asked.length, asked + 1, 'se preguntó UNA vez')
  const spec = a.asked.at(-1)
  assert.match(spec.question, /Mundo de Ana/)
  assert.ok(spec.points.some((p) => /confianza|ver y cambiar/.test(p.t)), 'dice que quien aloja puede ver y cambiar el mundo')
  assert.equal(r.rot.on, true); assert.equal(r.rot.origin, true)
  assert.equal(a.g.host.get(v.id).consented, true)
  assert.equal(a.g.host.get(v.id).open, true)
  assert.match(a.g.host.get(v.id).rot.sid, /^[0-9a-f]{32}$/)
})

test('la sala anuncia el servidor rotativo y un miembro puede ser candidato: recibe el mundo, idéntico, con confirmación', async () => {
  const [a, b] = [P.ana, P.beto]
  const known = await until(async () => (await b.state()).rotKnown[0], 30_000, 'el anuncio llega a Beto')
  assert.equal(known.name, 'Mundo de Ana'); assert.equal(known.game, 'terraria')
  assert.match(JSON.stringify(known), /Ana/)
  assert.ok(!JSON.stringify(known).includes(os.tmpdir()), 'el anuncio no lleva rutas')
  // un anuncio que no existe, o una carpeta de otro juego, no valen
  const view = await b.h['gs:pick']()
  await assert.rejects(b.h['gs:rotJoin']({ room: 'sala1', sid: 'f'.repeat(32), pick: view.pick, cand: 0 }), /ya no está anunciado/)
  await assert.rejects(b.h['gs:rotJoin']({ room: 'sala1', sid: known.sid, pick: 'no-existe', cand: 0 }), /Vuelve a elegir/)
  // sin confirmación, nada
  b.ctl.answer = false
  await assert.rejects(b.h['gs:rotJoin']({ room: 'sala1', sid: known.sid, pick: view.pick, cand: 0, port: await freePort() }), /Cancelado/)
  assert.equal(b.g.host.list().length, 0, 'sin «sí» no se creó ningún servidor')
  // con confirmación
  b.ctl.answer = true
  const v = await b.h['gs:rotJoin']({ room: 'sala1', sid: known.sid, pick: view.pick, cand: 0, port: await freePort() })
  const spec = b.asked.at(-1)
  assert.match(spec.points.map((p) => p.t).join(' '), /previa/, 'avisa de que se sustituye el mundo y se guarda una copia previa')
  assert.equal(v.rot.on, true); assert.equal(v.rot.origin, false); assert.equal(v.name, 'Mundo de Ana')
  assert.equal(b.g.host.get(v.id).consented, true)
  // el mundo llega por la red y es idéntico; su programa no se toca
  await until(() => fs.existsSync(path.join(b.ctl.folder, 'Worlds', 'Casa.wld')), 40_000, 'el mundo llega a Beto')
  assert.equal(read(b.ctl.folder, 'Worlds/Casa.wld'), 'el mundo de Ana, v1')
  assert.equal(read(b.ctl.folder, exe), 'no es el juego de verdad')
  assert.equal((await b.state()).rotKnown.length, 0, 'ya no se anuncia como pendiente')
})

test('lo aloja uno solo, abierto a la sala, y los demás saben quién', async () => {
  await until(() => hostingNow().length === 1, 30_000, 'un anfitrión')
  const h = hostingNow()[0]
  const v = h.g.host.list().find((x) => x.rot?.on)
  await until(() => h.g.host.view(v.id).status === 'running', 30_000, 'encendido')
  const st = await until(() => h.g.rot.status(v.id)?.mine && h.g.rot.status(v.id), 20_000, 'él sabe que lo tiene')
  assert.equal(st.hosting, true)
  await until(async () => (await h.state()).servers.find((s) => s.id === v.id)?.shared, 20_000, 'abierto a la sala')
  assert.equal(hostingNow().length, 1)
  const other = [P.ana, P.beto].find((p) => p !== h)
  const ov = other.g.host.list().find((x) => x.rot?.on)
  const os_ = await until(() => other.g.rot.status(ov.id)?.holder === h.node.id && other.g.rot.status(ov.id), 20_000, 'el otro lo sabe')
  assert.equal(os_.mine, false)
})

test('quien no lo aloja no puede encenderlo a la fuerza: se le dice quién lo tiene; pasar el turno lo entrega con lo último', async () => {
  const h = hostingNow()[0]
  const other = [P.ana, P.beto].find((p) => p !== h)
  const hv = h.g.host.list().find((x) => x.rot?.on)
  const ov = other.g.host.list().find((x) => x.rot?.on)
  await assert.rejects(other.h['gs:start'](ov.id), /Ya lo aloja/)
  // el anfitrión hace un cambio en el mundo y pasa el turno desde «Apagar»
  fs.writeFileSync(path.join(h.ctl.folder === undefined ? '' : (h.g.host.get(hv.id).dir), 'Worlds', 'Ultimo.wld'), 'lo último antes de irme')
  await h.h['gs:stop'](hv.id)
  const next = await until(() => hostingNow().find((p) => p !== h && p.g.host.list().some((x) => x.rot?.on && x.status === 'running')), 40_000, 'el otro lo toma')
  const nv = next.g.host.list().find((x) => x.rot?.on)
  assert.equal(read(next.g.host.get(nv.id).dir, 'Worlds/Ultimo.wld'), 'lo último antes de irme', 'arranca con la copia final del anterior')
  assert.equal(h.g.host.view(hv.id).status, 'stopped')
  await until(async () => (await next.state()).servers.find((s) => s.id === nv.id)?.shared, 20_000, 'abierto a la sala por el nuevo anfitrión')
  await until(async () => !(await h.state()).servers.find((s) => s.id === hv.id)?.shared, 20_000, 'cerrado en el anterior')
})

test('apagar para todos se respeta hasta que alguien pide jugar', async () => {
  const h = hostingNow()[0]
  const hv = h.g.host.list().find((x) => x.rot?.on)
  const other = [P.ana, P.beto].find((p) => p !== h)
  const ov = other.g.host.list().find((x) => x.rot?.on)
  await h.h['gs:rotStop'](hv.id, { pass: false })
  await until(() => h.g.host.view(hv.id).status === 'stopped', 20_000, 'apagado')
  await sleep(LEASE.leaseMs + 2500)
  assert.equal(hostingNow().length, 0, 'nadie lo enciende solo')
  const r = await other.h['gs:rotPlay'](ov.id, {})
  assert.equal(r.ok, true)
  // alguien lo enciende (no tiene por qué ser quien lo pidió: el turno lo decide el reparto, y a todos les sirve el mismo servidor)
  await until(() => hostingNow().length === 1, 30_000, 'se enciende tras pedirlo')
  await sleep(1500)
  assert.equal(hostingNow().length, 1, 'y sigue habiendo uno solo')
})

test('la interfaz no puede escribir el registro rotativo ni el permiso: solo hay órdenes que PIDEN', async () => {
  const b = P.beto
  const names = Object.keys(b.h).filter((n) => /rot/i.test(n)).sort()
  assert.deepEqual(names, ['gs:rotEnable', 'gs:rotJoin', 'gs:rotOff', 'gs:rotPlay', 'gs:rotStop', 'gs:rotWilling'])
  assert.ok(!Object.keys(b.h).some((n) => /consent|setRot|mark/i.test(n)))
  // `gs:create` ignora un `rot` que le intenten colar
  const view = await b.h['gs:pick']()
  const v = await b.h['gs:create']({ pick: view.pick, cand: 0, name: 'Otro', port: await freePort(), share: false, rot: { sid: 'a'.repeat(32), on: true, origin: true }, consented: true })
  assert.equal(b.g.host.get(v.id).rot ?? null, null)
  assert.equal(b.g.host.get(v.id).consented, false)
  await b.h['gs:remove'](v.id)
})

test('dejar el alojamiento por turnos: el servidor y su mundo siguen siendo de la persona, y quitarlo no borra la carpeta', async () => {
  const c = P.carla
  const known = await until(async () => (await c.state()).rotKnown[0], 30_000, 'el anuncio llega a Carla')
  const view = await c.h['gs:pick']()
  const v = await c.h['gs:rotJoin']({ room: 'sala1', sid: known.sid, pick: view.pick, cand: 0, port: await freePort() })
  await until(() => fs.existsSync(path.join(c.ctl.folder, 'Worlds', 'Casa.wld')), 40_000, 'el mundo llega a Carla')
  const r = await c.h['gs:rotOff'](v.id)
  assert.equal(r.rot, null)
  assert.ok(c.g.host.get(v.id), 'el servidor sigue ahí')
  assert.ok(fs.existsSync(path.join(c.ctl.folder, 'Worlds', 'Casa.wld')), 'su mundo sigue ahí')
  await c.h['gs:remove'](v.id)
  assert.ok(fs.existsSync(path.join(c.ctl.folder, 'Worlds', 'Casa.wld')), 'quitar el servidor no borra su carpeta')
})
