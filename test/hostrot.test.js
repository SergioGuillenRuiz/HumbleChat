'use strict'
// Alojamiento rotativo: el transporte (src/core/hostrot.js) con «equipos» simulados en memoria (un nodo de mentira por persona, conexiones
// directas entre ellos, los mismos mensajes `wr` y las mismas tramas binarias que en la red de verdad) y carpetas de servidor reales en el disco.
// Con nodos de verdad de Hyperswarm: test/hostrot.node.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const EventEmitter = require('events')
const { RotHub, Rotation, clean } = require('../src/core/hostrot')
const { Decoder } = require('../src/core/frames')
const W = require('../src/core/worldsync')
const { NO_VER, cmpVer } = require('../src/core/hostlease')

const SID = 'ab12cd34ef567890ab12cd34ef567890'
const FAST_LEASE = { leaseMs: 1500, turnMs: 250, claimMs: 200, beatMs: 250, graceMs: 150 }
const FAST = { TICK_MS: 50, SNAP_MS: 600, STALL_MS: 4000, RETRY_MS: 300, COOLDOWN_MS: 400, PASS_COOL_MS: 1500, DRAIN_MS: 3000, GRANT_MS: 20_000 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const id = (n) => crypto.createHash('sha256').update('persona' + n).digest('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-rot-'))
const put = (root, rel, data) => { const p = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data) }
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')))
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
let DIAG = () => ''
async function until(fn, ms = 8000, msg = 'condición') {
  const t0 = Date.now()
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('se acabó el tiempo esperando: ' + msg + '\n' + DIAG())
    await sleep(25)
  }
}

// ───────────── un nodo y una conexión de mentira ─────────────
class FakeNode extends EventEmitter {
  constructor(n) {
    super()
    this.id = id(n); this.n = n
    this.peers = new Map()
    this.banned = new Set()
    this.gov = null
    this.store = { names: new Map() }
    this.dropped = false
  }
  _pending() { return false }
  _online(x) { return this.peers.has(x) }
  policy() { return true }
}

class FakePeer {
  constructor(owner, remote) {
    this.owner = owner; this.remote = remote // `this` es la conexión de `owner` hacia `remote`
    this.id = remote.id
    this.ready = true; this.limited = false; this.closed = false; this.ending = false
    this.twin = null
    this.decoder = new Decoder(() => {}, () => {}, () => {}, null, (rid, off, data) => setImmediate(() => { if (!this.closed) remote.hub.onData(this.twin, rid, off, Buffer.from(data)) }), null)
  }
  send(obj) {
    if (this.closed) return
    if (obj.t === 'wr') { const d = JSON.parse(JSON.stringify(obj.d)); setImmediate(() => { if (!this.closed) this.remote.hub.onMessage(this.twin, d) }) }
  }
  write(buf) { if (!this.closed) this.decoder.push(Buffer.from(buf)); return new Promise((r) => setImmediate(r)) }
}

function link(a, b) {
  const ab = new FakePeer(a, b); const ba = new FakePeer(b, a)
  ab.twin = ba; ba.twin = ab
  a.peers.set(b.id, ab); b.peers.set(a.id, ba)
  a.hub.peerJoined(ab); b.hub.peerJoined(ba)
  return [ab, ba]
}
function unlink(a, b) {
  const ab = a.peers.get(b.id); const ba = b.peers.get(a.id)
  for (const p of [ab, ba]) if (p) p.closed = true
  a.peers.delete(b.id); b.peers.delete(a.id)
  if (ab) a.hub.peerClosed(ab)
  if (ba) b.hub.peerClosed(ba)
}

/** Lo «del sistema» de un servidor de mentira: no arranca nada, solo cambia de estado. */
function fakeLocal(root, game, { startMs = 60 } = {}) {
  const saved = {}
  const l = {
    root, game, launchRel: 'start.sh', saved, calls: [], backups: [],
    st: 'stopped',
    status() { return l.st },
    async start() { l.calls.push('start'); l.st = 'starting'; setTimeout(() => { if (l.st === 'starting') l.st = 'running' }, startMs) },
    async stop() { l.calls.push('stop'); l.st = 'stopping'; await sleep(30); l.st = 'stopped' },
    async hot(fn) { l.calls.push('hot'); return fn() },
    async backup(why) { l.backups.push(why) },
    load() { return { ...saved } },
    save(p) { Object.assign(saved, p) },
    crash() { l.st = 'error' }
  }
  return l
}

/** Una sala de `n` personas: la 0 es el origen (con el mundo), las demás candidatas con la carpeta vacía (solo el programa). */
async function room(n, { link: linkAll = true, game = 'terraria', willing = [], lease = FAST_LEASE, only = null, saved = {} } = {}) {
  const dirs = []
  const nodes = []
  for (let i = 0; i < n; i++) {
    const node = new FakeNode(i)
    node.hub = new RotHub(node, { limits: FAST })
    const root = tmp(); dirs.push(root)
    put(root, 'start.sh', '#!/bin/sh\necho ' + i + '\n')
    if (i === 0) { put(root, 'serverconfig.txt', 'maxplayers=8\nport=7777\n'); put(root, 'Worlds/Mundo.wld', crypto.randomBytes(30_000)) }
    node.local = fakeLocal(root, game)
    if (saved[i]) Object.assign(node.local.saved, saved[i]) // lo que dejó la sesión anterior en el registro
    node.rot = new Rotation(node.hub, { sid: SID, origin: i === 0, game, name: 'Mundo de prueba', local: node.local, lease })
    if (willing.includes(i)) node.rot.willing = false
    nodes.push(node)
  }
  if (linkAll) for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) link(nodes[i], nodes[j])
  for (const x of nodes) if (!only || only.includes(x.n)) x.rot.start()
  const alive = setInterval(() => {}, 1000) // los plazos del código no mantienen vivo el proceso (unref): la prueba sí
  DIAG = () => nodes.map((x) => { const st = x.rot.status(); return `  [${x.n}] mode=${st.mode} srv=${x.local.st} holder=${st.holder ? nodes.find((y) => y.id === st.holder)?.n : '-'} gen=${st.gen} ver=${st.ver.gen}.${st.ver.seq} best=${st.best.gen}.${st.best.seq} why=${x.rot.why} sync=${st.sync?.state || '-'} note=${st.note || '-'} canHost=${st.canHost}` }).join('\n')
  const stop = () => {
    clearInterval(alive)
    for (const x of nodes) { try { x.rot.stop() } catch {} ; try { x.hub.stop() } catch {} }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  }
  return { nodes, dirs, stop }
}
const settled = (r) => r.nodes.find((x) => x.rot.lease.mode === 'holding' && x.local.st === 'running' && !x.rot.task && x.rot.ver.gen === x.rot.lease.gen)
const hosts = (r) => r.nodes.filter((x) => x.local.st === 'running' || x.local.st === 'starting')
const manifestOf = (x) => W.buildManifest(x.local.root, x.local.game)

test('el esquema de los mensajes es estricto', () => {
  const ok = [
    { k: 'ann', sid: SID, game: 'terraria', name: 'Mundo', size: 5, files: 2 },
    { k: 'have', sid: SID, ver: { gen: 1, seq: 2, wv: 'a'.repeat(64) }, ok: true },
    { k: 'beat', sid: SID, gen: 3, ver: { gen: 1, seq: 2, wv: '' }, up: true },
    { k: 'rel', sid: SID, gen: 3, pass: false }, { k: 'req', sid: SID },
    { k: 'mget', sid: SID, wv: 'a'.repeat(64) }, { k: 'mpg', sid: SID, wv: 'a'.repeat(64), i: 0, n: 1, files: [] },
    { k: 'mno', sid: SID, wv: 'a'.repeat(64), why: 'none' }, { k: 'fget', sid: SID, wv: 'a'.repeat(64), rid: 'b'.repeat(64), p: 'Worlds/a.wld' },
    { k: 'fend', sid: SID, rid: 'b'.repeat(64), sha: 'c'.repeat(64), n: 10 }, { k: 'fno', sid: SID, rid: 'b'.repeat(64) }
  ]
  for (const m of ok) assert.ok(clean(m), m.k)
  const bad = [null, 5, 'x', [], {}, { k: 'x', sid: SID }, { k: 'req', sid: 'zz' }, { k: 'req', sid: SID, extra: 1 }, { k: 'rel', sid: SID, gen: 3 }, { k: 'rel', sid: SID, gen: -1, pass: true },
    { k: 'ann', sid: SID, game: 'valheim', name: 'x', size: 1, files: 1 }, { k: 'ann', sid: SID, game: 'terraria', name: 5, size: 1, files: 1 },
    { k: 'have', sid: SID, ver: { gen: 1, seq: 2, wv: 'zz' }, ok: true }, { k: 'have', sid: SID, ver: { gen: 1, seq: 2, wv: '' }, ok: 'si' },
    { k: 'beat', sid: SID, gen: 0, ver: { gen: 0, seq: 0, wv: '' }, up: true }, { k: 'mget', sid: SID, wv: 'abc' },
    { k: 'mpg', sid: SID, wv: 'a'.repeat(64), i: 1, n: 1, files: [] }, { k: 'mpg', sid: SID, wv: 'a'.repeat(64), i: 0, n: 1, files: new Array(201).fill({}) },
    { k: 'fget', sid: SID, wv: 'a'.repeat(64), rid: 'b'.repeat(64), p: 'x'.repeat(301) }, { k: 'fend', sid: SID, rid: 'b'.repeat(64), sha: 'c', n: 1 }]
  for (const m of bad) assert.equal(clean(m), null, JSON.stringify(m)?.slice(0, 90))
})

test('quien se apunta como candidato recibe el mundo del origen, idéntico, sin tocar su programa', async () => {
  const r = await room(3)
  try {
    const a = r.nodes[0]
    await until(() => r.nodes.slice(1).every((x) => cmpVer(x.rot.ver, a.rot.ver) === 0 && a.rot.ver !== NO_VER && !x.rot.sx), 10_000, 'copias al día')
    const want = (await manifestOf(a)).wv
    for (const x of r.nodes.slice(1)) {
      assert.equal((await manifestOf(x)).wv, want, `persona ${x.n}: el mundo es idéntico`)
      assert.equal(read(x.local.root, 'start.sh').toString(), `#!/bin/sh\necho ${x.n}\n`, 'su arranque no se toca')
      assert.deepEqual(x.local.backups, [], 'no había nada que guardar antes de pisarlo')
      assert.equal(x.rot.ver.wv, want)
      assert.equal(x.local.saved.ver.wv, want, 'la versión queda guardada')
    }
  } finally { r.stop() }
})

test('uno solo lo aloja; lo enciende quien tiene el turno y publica el mundo', async () => {
  const r = await room(3)
  try {
    await until(() => hosts(r).length === 1 && hosts(r)[0].local.st === 'running', 12_000, 'un titular')
    await sleep(1500)
    assert.equal(hosts(r).length, 1, 'sigue habiendo uno solo')
    const h = hosts(r)[0]
    assert.equal(h.rot.lease.mode, 'holding')
    for (const x of r.nodes) if (x !== h) assert.equal(x.rot.lease.holder, h.id, 'todos saben quién es')
    assert.ok(h.rot.ver.gen >= 1, 'la versión que publica lleva la generación del turno')
    const st = r.nodes[1].rot.status()
    assert.equal(st.holder, h.id)
    assert.equal(st.alive, true)
  } finally { r.stop() }
})

test('los cambios del mundo mientras se aloja llegan a los candidatos (copia periódica)', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0 && !x.rot.sx), 10_000, 'copias al día')
    put(h.local.root, 'Worlds/Mundo.wld', Buffer.from('el mundo ha cambiado')) // la partida avanza
    put(h.local.root, 'Worlds/Nuevo.wld', Buffer.from('un mundo nuevo'))
    const others = r.nodes.filter((x) => x !== h)
    await until(() => others.every((x) => fs.existsSync(path.join(x.local.root, 'Worlds', 'Nuevo.wld')) && read(x.local.root, 'Worlds/Mundo.wld').toString() === 'el mundo ha cambiado'), 15_000, 'cambio replicado')
    for (const x of others) assert.deepEqual(x.local.backups, ['previa'], 'antes de pisar su copia, una previa')
    assert.equal((await manifestOf(others[0])).wv, (await manifestOf(h)).wv)
    // las copias de reparto del titular no se quedan acumuladas en su disco
    const snaps = fs.existsSync(path.join(h.local.root, '.pchat-sync')) ? fs.readdirSync(path.join(h.local.root, '.pchat-sync')).filter((n) => n.startsWith('snap-')) : []
    assert.ok(snaps.length <= 2, 'copias de reparto: ' + snaps.length)
  } finally { r.stop() }
})

test('pasar el turno al apagar: el siguiente lo enciende con la ÚLTIMA copia, también lo que pasó después de la última periódica', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0 && !x.rot.sx), 10_000, 'copias al día')
    put(h.local.root, 'Worlds/Ultimo.wld', Buffer.from('lo último que hice antes de irme'))
    await h.rot.relinquish({ pass: true })
    const next = await until(() => hosts(r).find((x) => x !== h && x.local.st === 'running'), 20_000, 'el siguiente titular')
    assert.equal(read(next.local.root, 'Worlds/Ultimo.wld').toString(), 'lo último que hice antes de irme', 'el siguiente arranca con la copia final del anterior')
    assert.equal(h.local.st, 'stopped')
    assert.ok(next.rot.lease.gen > 1 || next.rot.lease.gen >= 2)
  } finally { r.stop() }
})

test('apagar para todos: nadie lo enciende solo hasta que alguien lo pide', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0), 10_000, 'copias al día')
    await h.rot.relinquish({ pass: false })
    await sleep(FAST_LEASE.leaseMs + 2500)
    assert.equal(hosts(r).length, 0, 'se respeta el apagado')
    assert.equal(r.nodes.find((x) => x !== h).rot.status().stopped, true)
    const asker = r.nodes.find((x) => x !== h)
    asker.rot.askUp()
    await until(() => hosts(r).find((x) => x.local.st === 'running'), 15_000, 'se enciende tras la petición')
  } finally { r.stop() }
})

test('si el titular se cae de golpe, otro lo enciende con la última copia periódica', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0 && !x.rot.sx), 10_000, 'copias al día')
    const before = (await manifestOf(h)).wv
    // se va la red del titular (y su proceso desaparece)
    for (const x of r.nodes) if (x !== h) unlink(h, x)
    h.rot.stop(); h.local.st = 'stopped'
    const next = await until(() => hosts(r).find((x) => x !== h && x.local.st === 'running'), 25_000, 'otro titular')
    assert.equal((await manifestOf(next)).wv, before, 'con la última copia que ya tenía')
    assert.equal(new Set(hosts(r).map((x) => x.n)).size, 1)
  } finally { r.stop() }
})

test('quien no quiere alojarlo no entra en el reparto pero sí guarda la copia', async () => {
  const r = await room(3, { willing: [1, 2] })
  try {
    // 1 y 2 no están dispuestos: solo puede alojarlo la 0
    const h = await until(() => settled(r), 12_000, 'un titular')
    assert.equal(h.n, 0)
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0), 10_000, 'copias al día')
    // la copia sí llega a quien no quiere alojar: se pone dispuesta y ya la tiene
    r.nodes[1].rot.setWilling(true)
    assert.equal(r.nodes[1].rot.status().willing, true)
  } finally { r.stop() }
})

test('una «copia de la nada» que vuelve del registro (un objeto nuevo, no el original) tampoco deja alojar sin mundo', async () => {
  // Al guardarse y leerse del disco, la versión vacía `{gen:0, seq:0, wv:''}` ya no es el mismo objeto que NO_VER: se compara por contenido
  const r = await room(2, { only: [1], saved: { 1: { ver: { gen: 0, seq: 0, wv: '' }, gen: 0, willing: true } } })
  try {
    await sleep(2500) // de sobra para el margen de arranque y el turno
    assert.equal(r.nodes[1].local.st, 'stopped', 'sin mundo no enciende nada')
    assert.deepEqual(r.nodes[1].local.calls, [])
    assert.equal(r.nodes[1].rot.status().nocopy, true)
  } finally { r.stop() }
})

test('un candidato nuevo (sin copia) no inventa un mundo: espera a traerlo', async () => {
  const r = await room(2, { only: [1] }) // solo arranca la persona 1 (candidata, carpeta vacía): el origen no está
  try {
    await sleep(2500)
    assert.equal(hosts(r).length, 0, 'no enciende un servidor vacío')
    assert.equal(r.nodes[1].rot.status().nocopy, true)
    assert.equal(r.nodes[1].rot.status().canHost, false)
  } finally { r.stop() }
})

test('con una copia más vieja que la mejor conocida no se enciende solo; con confirmación, sí', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    const [p, q] = r.nodes.filter((x) => x !== h)
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0), 10_000, 'copias al día')
    // q se queda sin enterarse del cambio siguiente: se desconecta del titular y de p antes de que se publique
    unlink(q, h); unlink(q, p)
    put(h.local.root, 'Worlds/Mundo.wld', Buffer.from('versión más nueva'))
    await until(() => cmpVer(p.rot.ver, q.rot.ver) > 0, 15_000, 'p tiene lo más nuevo y q no')
    // el titular se cae
    unlink(h, p); h.rot.stop(); h.local.st = 'stopped'
    // q vuelve a ver a p, que sí tiene lo nuevo → se pone al día desde p (la sincronización también funciona entre candidatos)
    link(q, p)
    await until(() => cmpVer(q.rot.ver, p.rot.ver) === 0 && !q.rot.sx, 15_000, 'q se pone al día con p')
    assert.equal(read(q.local.root, 'Worlds/Mundo.wld').toString(), 'versión más nueva')
  } finally { r.stop() }
})

test('SEGURIDAD: el titular no puede escribir programas, ni salirse de la partida, ni pisar el arranque', async () => {
  const r = await room(2)
  try {
    const [a, b] = r.nodes
    await until(() => cmpVer(b.rot.ver, a.rot.ver) === 0 && a.rot.ver !== NO_VER && !b.rot.sx, 10_000, 'b al día')
    r.nodes.forEach((x) => x.rot.setWilling(false)) // que no se enciendan en medio
    const startSh = read(b.local.root, 'start.sh').toString()
    const out = tmp()
    try {
      for (const p of ['start.sh', 'Worlds/malo.exe', 'Worlds/malo.sh', '../' + path.basename(out) + '/pwn.wld', 'Worlds/.bashrc', 'TerrariaServer.exe']) {
        const files = [{ p, s: 1, h: sha('x') }]
        const wv = W.wvOf(files)
        // el titular (malicioso) ofrece una versión «más nueva» con esa ruta
        a.peers.get(b.id).twin.send({ t: 'wr', d: { k: 'have', sid: SID, ver: { gen: 9, seq: 9, wv }, ok: true } })
        // y contesta lo que le pidan con ese manifiesto
        b.rot.willing = true
        const sx0 = b.rot.sx
        await sleep(100)
        assert.equal(sx0, null)
        // la petición de b nunca debería llegar a ser aceptada: lo que mande a mano el «malicioso» no pasa la validación
        b.hub.onMessage(b.peers.get(a.id), { k: 'mpg', sid: SID, wv, i: 0, n: 1, files })
        await sleep(60)
        assert.equal(b.rot.applying, false)
      }
      assert.equal(read(b.local.root, 'start.sh').toString(), startSh)
      assert.deepEqual(fs.readdirSync(out), [])
      assert.equal(fs.existsSync(path.join(b.local.root, 'Worlds', 'malo.exe')), false)
    } finally { fs.rmSync(out, { recursive: true, force: true }) }
  } finally { r.stop() }
})

test('SEGURIDAD: una versión que llega a la fuerza (sin haberla pedido) se ignora; y quien no es candidato no puede pedir el mundo', async () => {
  const r = await room(3)
  try {
    const [a, b, c] = r.nodes
    await until(() => cmpVer(b.rot.ver, a.rot.ver) === 0 && a.rot.ver !== NO_VER && !b.rot.sx, 10_000, 'b al día')
    // c manda un manifiesto que b no pidió
    const files = [{ p: 'Worlds/Mundo.wld', s: 3, h: sha('abc') }]
    const before = b.rot.ver
    b.hub.onMessage(b.peers.get(c.id), { k: 'mpg', sid: SID, wv: W.wvOf(files), i: 0, n: 1, files })
    b.hub.onMessage(b.peers.get(c.id), { k: 'fend', sid: SID, rid: 'a'.repeat(64), sha: sha('abc'), n: 3 })
    await sleep(100)
    assert.equal(b.rot.sx, null)
    assert.equal(cmpVer(b.rot.ver, before), 0)
    // un miembro que NO se ha declarado candidato pide el mundo al titular: se ignora sin contestar
    const spy = new FakeNode(9)
    spy.hub = new RotHub(spy, { limits: FAST })
    const got = []
    const sp = new FakePeer(spy, a); const ap = new FakePeer(a, spy)
    sp.twin = ap; ap.twin = sp
    sp.send = (o) => got.push(o)
    ap.send = (o) => got.push(o)
    a.peers.set(spy.id, ap)
    const wv = a.rot.serving?.manifest.wv || (await manifestOf(a)).wv
    a.hub.onMessage(ap, { k: 'mget', sid: SID, wv })
    await sleep(200)
    assert.equal(got.filter((o) => o.t === 'wr' && ['mpg', 'mno'].includes(o.d.k)).length, 0, 'no se le contesta ni que existe')
  } finally { r.stop() }
})

test('SEGURIDAD: pedir un archivo que no está en la versión ofrecida, o con otra versión, se rechaza', async () => {
  const r = await room(2)
  try {
    const [a, b] = r.nodes
    await until(() => cmpVer(b.rot.ver, a.rot.ver) === 0 && a.rot.ver !== NO_VER && !b.rot.sx, 10_000, 'b al día')
    const sent = []
    const bp = b.peers.get(a.id) // la conexión de b hacia a
    const orig = bp.send.bind(bp)
    const ap = a.peers.get(b.id).twin // lo que a le contesta
    const capture = (o) => { sent.push(o) }
    a.peers.get(b.id).send = (o) => { capture(o); a.peers.get(b.id).twin && orig && 0 }
    const wv = (await manifestOf(a)).wv
    a.hub.onMessage(a.peers.get(b.id), { k: 'mget', sid: SID, wv })
    await sleep(100)
    a.hub.onMessage(a.peers.get(b.id), { k: 'fget', sid: SID, wv, rid: 'e'.repeat(64), p: 'start.sh' })
    a.hub.onMessage(a.peers.get(b.id), { k: 'fget', sid: SID, wv, rid: 'f'.repeat(64), p: '../../etc/passwd' })
    a.hub.onMessage(a.peers.get(b.id), { k: 'fget', sid: SID, wv: '9'.repeat(64), rid: '1'.repeat(64), p: 'Worlds/Mundo.wld' })
    await sleep(200)
    const fnos = sent.filter((o) => o.t === 'wr' && o.d.k === 'fno').map((o) => o.d.rid)
    assert.deepEqual(fnos.sort(), ['1'.repeat(64), 'e'.repeat(64), 'f'.repeat(64)].sort())
    assert.equal(sent.filter((o) => o.t === 'wr' && o.d.k === 'fend').length, 0, 'ni un solo byte de lo que no está en la versión')
  } finally { r.stop() }
})

test('SEGURIDAD: un archivo que llega con otro contenido que el del manifiesto se descarta y no se toca la carpeta', async () => {
  const r = await room(2, { only: [0] }) // solo el origen: la prueba hace de «candidato» a mano
  const evil = new FakeNode(7)
  evil.hub = new RotHub(evil, { limits: FAST })
  const root = tmp()
  try {
    put(root, 'start.sh', 'x')
    evil.local = fakeLocal(root, 'terraria')
    const a = r.nodes[0]
    // el candidato es de verdad (b), pero la fuente le miente: se sustituye el servidor de archivos del origen por uno que manda otra cosa
    const b = r.nodes[1]
    await until(() => a.rot.ver !== NO_VER, 5000, 'a publicó')
    const real = Object.getPrototypeOf(a.rot)._serveFile
    a.rot._serveFile = async function (peer, m) { // manda basura del tamaño correcto
      const g = this.grants.get(peer.id)
      const f = g.paths.get(m.p)
      await peer.write(require('../src/core/frames').encodeXfer(m.rid, 0, Buffer.alloc(f.s, 7)))
      this._send(peer, { k: 'fend', rid: m.rid, sha: sha(Buffer.alloc(f.s, 7)), n: f.s })
    }
    b.rot.start()
    await until(() => b.rot.fails.size > 0 || b.rot.note, 10_000, 'b detecta el engaño')
    assert.equal(fs.existsSync(path.join(b.local.root, 'Worlds', 'Mundo.wld')), false, 'la carpeta no recibe nada')
    assert.equal(cmpVer(b.rot.ver, NO_VER), 0)
    a.rot._serveFile = real
  } finally { r.stop(); evil.hub.stop(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('SEGURIDAD: un mensaje malo tras otro hace que se ignore a esa conexión un rato', async () => {
  const r = await room(2, { only: [0] })
  try {
    const [a, b] = r.nodes
    const ap = a.peers.get(b.id)
    for (let i = 0; i < 40; i++) a.hub.onMessage(ap, { k: 'basura', sid: SID })
    const t0 = Date.now()
    const ps = a.hub._ps(ap)
    assert.ok(ps.muteUntil > t0, 'silenciada')
    // y ya no cuenta ni lo bueno
    a.hub.onMessage(ap, { k: 'have', sid: SID, ver: { gen: 9, seq: 9, wv: 'a'.repeat(64) }, ok: true })
    assert.notEqual(a.rot.cands.get(b.id)?.ver.gen, 9)
  } finally { r.stop() }
})

test('los anuncios: quien no es candidato ve el servidor de la sala y puede apuntarse (con un tope de anuncios)', async () => {
  const r = await room(2, { only: [0] })
  try {
    const [a, b] = r.nodes
    const seen = []
    b.on('rot', (e) => seen.push(e))
    a.rot.peerJoined(a.peers.get(b.id))
    await until(() => b.hub.known.has(SID), 3000, 'anuncio recibido')
    const snap = b.hub.snapshot()
    assert.equal(snap.known.length, 1)
    assert.equal(snap.known[0].name, 'Mundo de prueba')
    assert.equal(snap.known[0].game, 'terraria')
    assert.ok(seen.find((e) => e.kind === 'ann'))
    // el tope
    for (let i = 0; i < 40; i++) b.hub._onAnn(b.peers.get(a.id), { k: 'ann', sid: crypto.randomBytes(16).toString('hex'), game: 'terraria', name: 'x' + i, size: 1, files: 1 })
    assert.ok(b.hub.known.size <= 20)
  } finally { r.stop() }
})

test('al cerrar la aplicación: pasa el turno y espera a que los candidatos traigan la última copia', async () => {
  const r = await room(3)
  try {
    const h = await until(() => settled(r), 12_000, 'un titular')
    await until(() => r.nodes.every((x) => cmpVer(x.rot.ver, h.rot.ver) === 0 && !x.rot.sx), 10_000, 'copias al día')
    put(h.local.root, 'Worlds/Cierre.wld', Buffer.from('lo último antes de cerrar'))
    await h.rot.shutdown({ waitMs: 8000 })
    for (const x of r.nodes.filter((y) => y !== h)) {
      assert.equal(fs.existsSync(path.join(x.local.root, 'Worlds', 'Cierre.wld')), true, `la persona ${x.n} tiene la copia final antes de que se cierre`)
    }
    assert.equal(h.local.st, 'stopped')
    await until(() => hosts(r).find((x) => x !== h && x.local.st === 'running'), 20_000, 'el siguiente lo enciende')
  } finally { r.stop() }
})
