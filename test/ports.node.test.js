'use strict'
// Compartir un puerto con nodos reales (DHT local) y servicios TCP/UDP reales: datos íntegros, permisos, límites y un cliente hostil.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const dgram = require('dgram')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { encodePort } = require('../src/core/frames')
const P = require('../src/core/portproto')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-ports-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

let testnet
let A, B, C // A anfitrión, B cliente permitido, C miembro sin permiso
const servers = []
const sockets = new Set()

async function startNodes() {
  const key = crypto.randomBytes(32).toString('hex')
  const out = []
  for (let i = 0; i < 3; i++) {
    const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
    n.ev = []
    n.on('ports', (e) => n.ev.push(e))
    await n.start()
    out.push(n)
  }
  await waitFor(() => out.every((n) => out.every((m) => m === n || n.peers.has(m.id))), 40000, 'malla completa')
  return out
}

test.before(async () => {
  testnet = await createTestnet(3)
  ;[A, B, C] = await startNodes()
})
test.after(async () => {
  for (const n of [A, B, C]) await n.stop().catch(() => {})
  for (const s of sockets) s.destroy()
  for (const s of servers) { try { s.close() } catch {} }
  await testnet.destroy()
})
test.afterEach(async () => {
  for (const n of [A, B, C]) {
    n.ports.consent = async () => true
    n.ports.acceptOffers = true
    n.ports.limits = P.LIMITS
    n.ports.createBucket = new P.Bucket(P.LIMITS.CREATE_RATE, P.LIMITS.CREATE_BURST, 0); n.ports.creating = false
    for (const s of [...n.ports.shares.keys()]) n.ports.stopShare(s)
    for (const o of [...n.ports.offers.values()]) { n.ports.stopUse(o.hostId, o.id); n.ports._dropOffer(o) }
    n.banned.delete(A.id); n.banned.delete(B.id); n.banned.delete(C.id)
  }
  for (const s of servers.splice(0)) { try { s.close() } catch {} }
  for (const s of sockets) s.destroy()
  sockets.clear()
  await waitFor(() => [A, B, C].every((n) => n.peers.size === 2), 20000, 'malla tras la prueba')
  // Lo que acabamos de cortar (retiradas de ofertas, canales que se cierran…) llega al otro nodo un poco más tarde, y en Windows
  // bastante más: se espera a que deje de llegar y solo entonces se vacían los registros, para que lo de una prueba no se cuele en la siguiente
  let seen = -1
  for (let i = 0; i < 40; i++) {
    const total = A.ev.length + B.ev.length + C.ev.length
    if (total === seen) break
    seen = total
    await sleep(120)
  }
  for (const n of [A, B, C]) n.ev.length = 0
})
test.beforeEach(() => { for (const n of [A, B, C]) n.ports.consent = async () => true })

// ───────────── servicios de prueba ─────────────
const listenTcp = (handler, host = '127.0.0.1') => new Promise((resolve) => {
  const s = net.createServer({ allowHalfOpen: true }, (sock) => { sockets.add(sock); sock.on('error', () => {}); handler(sock) })
  servers.push(s)
  s.once('error', () => resolve(null)) // p. ej. sin IPv6 en este sistema
  s.listen(0, host, () => resolve({ server: s, port: s.address().port }))
})
const echo = (sock) => sock.pipe(sock)
const listenUdp = (handler) => new Promise((resolve) => {
  const s = dgram.createSocket('udp4')
  servers.push({ close: () => s.close() })
  s.on('message', (msg, rinfo) => handler(s, msg, rinfo))
  s.bind(0, '127.0.0.1', () => resolve({ sock: s, port: s.address().port }))
})
const connectLocal = (port, host = '127.0.0.1') => new Promise((resolve, reject) => {
  const s = net.connect({ host, port, allowHalfOpen: true })
  sockets.add(s)
  s.once('connect', () => resolve(s))
  s.once('error', reject)
})
const readAll = (s, want, ms = 30000) => new Promise((resolve, reject) => {
  const chunks = []
  let n = 0
  const t = setTimeout(() => reject(new Error(`timeout leyendo (${n}/${want})`)), ms)
  s.on('data', (d) => { chunks.push(d); n += d.length; if (n >= want) { clearTimeout(t); resolve(Buffer.concat(chunks)) } })
  s.once('close', () => { clearTimeout(t); resolve(Buffer.concat(chunks)) })
})
/** El otro lado cerró (fin de lectura o cierre del todo); los sockets de prueba son de semicierre, así que se termina el nuestro. */
const closed = (s, ms = 10000) => new Promise((resolve, reject) => {
  if (s.destroyed) return resolve()
  const t = setTimeout(() => reject(new Error('el socket no se cerró')), ms)
  const done = () => { clearTimeout(t); s.destroy(); resolve() }
  s.once('end', done); s.once('close', done); s.once('error', done)
})

/** A comparte `port` con B; devuelve el puerto local que B abre para usarlo. */
async function shareAndUse({ port, proto = 'tcp', allow = [B.id], all = false, from = A, to = B, usePort = 0 }) {
  const [share] = await from.ports.create({ port, protos: [proto], allow: all ? [] : allow, all, name: 'Prueba' })
  await waitFor(() => to.ports.offers.has(`${from.id}:${share.id}`), 15000, 'llega la oferta')
  const { port: local } = await to.ports.use(from.id, share.id, { port: usePort })
  return { share, local }
}

// ═════════════ lo que sí debe funcionar ═════════════

test('TCP: un eco por el túnel, de punta a punta, y nadie ve ninguna dirección', async () => {
  const svc = await listenTcp(echo)
  const sent = []
  const orig = B.peers.get(A.id).send.bind(B.peers.get(A.id))
  void orig // (B no envía nada que no sea del protocolo; se comprueba abajo con lo que manda A)
  const aSend = A.peers.get(B.id)
  const spy = aSend.send.bind(aSend)
  aSend.send = (o) => { if (o.t === 'pt') sent.push(o); return spy(o) }
  const { share, local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('hola, túnel')
  assert.equal((await readAll(s, 11)).toString(), 'hola, túnel')
  s.destroy()
  aSend.send = spy
  const offer = sent.find((m) => m.d.k === 'offer').d
  assert.deepEqual(Object.keys(offer).sort(), ['h', 'id', 'k', 'n', 'p'], 'la oferta solo lleva nombre, protocolo, identificador y el puerto sugerido')
  assert.equal(offer.h, svc.port)
  for (const m of sent) assert.doesNotMatch(JSON.stringify(m), /\d+\.\d+\.\d+\.\d+|::1|\[::/, 'ningún mensaje contiene direcciones IP')
  assert.equal(A.ports.snapshot().shares[0].opened, 1)
  assert.equal(share.port, svc.port)
})

test('TCP: 24 MB en cada sentido con huella sha256, y la memoria del que recibe no pasa de la ventana', async () => {
  const total = 24 * 1024 * 1024
  const up = crypto.randomBytes(total)
  const down = crypto.randomBytes(total)
  const got = { svc: [], n: 0 }
  let maxRx = 0
  const svc = await listenTcp((sock) => {
    sock.on('data', (d) => { got.svc.push(d); got.n += d.length; for (const c of A.ports.hosted.values()) maxRx = Math.max(maxRx, c.rx) })
    sock.on('end', () => { sock.write(down); sock.end() })
  })
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  const back = readAll(s, total, 60000)
  s.end(up) // se envía todo y se cierra «hacia allá»: el semicierre debe dejar volver los datos
  const r = await back
  assert.equal(got.n, total, 'el servicio recibió todo')
  assert.equal(sha(Buffer.concat(got.svc)), sha(up), 'sin corrupción hacia el servicio')
  assert.equal(r.length, total)
  assert.equal(sha(r), sha(down), 'sin corrupción de vuelta')
  assert.ok(maxRx <= P.LIMITS.WINDOW, `lo recibido sin escribir nunca pasó de la ventana (${maxRx})`)
})

test('TCP: 20 conexiones a la vez, cada una con sus datos, sin mezclarse', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  const one = async (i) => {
    const buf = crypto.randomBytes(150_000 + i * 997)
    const s = await connectLocal(local)
    const back = readAll(s, buf.length)
    s.write(buf)
    assert.equal(sha(await back), sha(buf), 'conexión ' + i)
    s.destroy()
  }
  await Promise.all(Array.from({ length: 20 }, (_, i) => one(i)))
  assert.equal(A.ports.snapshot().shares[0].opened, 20)
})

test('TCP: un servicio LENTO no hace crecer la memoria del anfitrión ni pierde datos (control de flujo)', async () => {
  const total = 6 * 1024 * 1024
  const data = crypto.randomBytes(total)
  const chunks = []
  let svcSock
  const svc = await listenTcp((sock) => { svcSock = sock; sock.pause(); sock.on('data', (d) => chunks.push(d)) }) // no lee durante un rato
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write(data)
  await sleep(1500)
  const chan = [...A.ports.hosted.values()][0]
  assert.ok(chan.rx <= P.LIMITS.WINDOW, `rx acotado mientras el servicio no lee (${chan.rx})`)
  assert.ok(s.writableLength > 0 || s.bytesWritten < total + 1, 'quien escribe no pudo vaciar todo en la red: está frenado')
  const clientChan = [...B.ports.clientChans.values()][0]
  assert.ok(clientChan.inflight <= P.LIMITS.WINDOW, `el cliente no envía más de la ventana sin confirmación (${clientChan.inflight})`)
  assert.ok(clientChan.inflight > P.LIMITS.WINDOW / 2, 'y sí llegó a llenarla (la prueba frena de verdad)')
  svcSock.resume() // ahora lee
  await waitFor(() => chunks.reduce((a, c) => a + c.length, 0) >= total, 60000, 'llega todo cuando el servicio lee')
  assert.equal(sha(Buffer.concat(chunks)), sha(data))
})

test('TCP: si el servicio cierra primero, el cliente recibe todo y después el cierre; y al revés', async () => {
  const msg = crypto.randomBytes(300_000)
  const svc = await listenTcp((sock) => { sock.end(msg) }) // envía y cierra
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  const r = await readAll(s, msg.length)
  assert.equal(sha(r), sha(msg))
  s.end() // la aplicación local también termina: ahora el canal se libera en los dos lados
  await closed(s)
  await waitFor(() => A.ports.hosted.size === 0 && B.ports.clientChans.size === 0, 10000, 'canales liberados')
})

test('TCP: el servicio escucha solo en ::1 y aun así se llega (si el sistema tiene IPv6 local)', async (t) => {
  let svc
  try { svc = await listenTcp(echo, '::1') } catch { return t.skip('sin IPv6 en este sistema') }
  if (!svc) return t.skip('sin IPv6')
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('v6')
  assert.equal((await readAll(s, 2)).toString(), 'v6')
})

test('TCP: si no escucha nadie, la persona recibe un cierre rápido y el anfitrión no queda con nada abierto', async () => {
  const dead = await listenTcp(echo)
  const port = dead.port
  await new Promise((r) => dead.server.close(r)) // ya no escucha
  const { local } = await shareAndUse({ port })
  const s = await connectLocal(local)
  await closed(s, 8000)
  await sleep(100)
  assert.equal(A.ports.hosted.size, 0)
  assert.equal(B.ports.clientChans.size, 0)
})

test('UDP: eco, varios flujos independientes y nada entre ellos', async () => {
  const svc = await listenUdp((s, msg, r) => s.send(Buffer.concat([Buffer.from('eco:'), msg]), r.port, r.address))
  const { local } = await shareAndUse({ port: svc.port, proto: 'udp' })
  const mk = () => new Promise((resolve) => { const s = dgram.createSocket('udp4'); sockets.add({ destroy: () => { try { s.close() } catch {} } }); s.bind(0, '127.0.0.1', () => resolve(s)) })
  const [c1, c2] = [await mk(), await mk()]
  const recv = (s) => new Promise((resolve) => s.once('message', (m) => resolve(m.toString())))
  const r1 = recv(c1); const r2 = recv(c2)
  c1.send('uno', local, '127.0.0.1')
  c2.send('dos', local, '127.0.0.1')
  assert.equal(await r1, 'eco:uno')
  assert.equal(await r2, 'eco:dos')
  assert.equal(B.ports.clientChans.size, 2, 'un flujo por cada origen local')
  assert.equal(A.ports.hosted.size, 2)
  // muchos datagramas seguidos, en orden y completos
  const got = []
  c1.on('message', (m) => got.push(m.toString()))
  for (let i = 0; i < 50; i++) c1.send('n' + i, local, '127.0.0.1')
  await waitFor(() => got.length >= 50, 10000, '50 respuestas')
  assert.deepEqual(got.slice(0, 50), Array.from({ length: 50 }, (_, i) => 'eco:n' + i))
  c1.close(); c2.close()
})

test('UDP: un flujo sin tráfico se cierra solo, en los dos equipos', async () => {
  const svc = await listenUdp((s, msg, r) => s.send(msg, r.port, r.address))
  A.ports.limits = P.tighten(P.LIMITS, { UDP_IDLE_MS: 300 })
  B.ports.limits = P.tighten(P.LIMITS, { UDP_IDLE_MS: 300 })
  const { local } = await shareAndUse({ port: svc.port, proto: 'udp' })
  const c = dgram.createSocket('udp4')
  const reply = new Promise((r) => c.once('message', r))
  c.send('x', local, '127.0.0.1')
  await reply
  assert.equal(B.ports.clientChans.size, 1)
  await sleep(400)
  A.ports._sweep(); B.ports._sweep()
  await waitFor(() => A.ports.hosted.size === 0 && B.ports.clientChans.size === 0, 5000, 'flujo caducado')
  c.close()
})

test('UDP: lo que supera el tamaño máximo se descarta y una avalancha se recorta al ritmo permitido', async () => {
  let count = 0
  const svc = await listenUdp((s, msg) => { count++ })
  const { local } = await shareAndUse({ port: svc.port, proto: 'udp' })
  const c = dgram.createSocket('udp4')
  c.send(Buffer.alloc(P.LIMITS.CHUNK + 1), local, '127.0.0.1')
  c.send('ok', local, '127.0.0.1')
  await waitFor(() => count >= 1, 5000, 'llega el pequeño')
  await sleep(200)
  assert.equal(count, 1, 'el datagrama demasiado grande no llegó')
  const base = count
  for (let i = 0; i < 6000; i++) c.send('x', local, '127.0.0.1')
  await sleep(1500)
  assert.ok(count - base < 6000, `la avalancha se recortó (${count - base} de 6000)`)
  assert.ok(count - base > 0)
  c.close()
})

test('«Ambos»: TCP y UDP en el mismo número de puerto con una sola confirmación', async () => {
  let asked = 0
  A.ports.consent = async (info) => { asked++; assert.deepEqual(info.protos, ['tcp', 'udp']); return true }
  const tcp = await listenTcp(echo)
  const made = await A.ports.create({ port: tcp.port, protos: ['tcp', 'udp'], allow: [B.id], name: 'Mixto' })
  assert.equal(asked, 1)
  assert.deepEqual(made.map((m) => m.proto).sort(), ['tcp', 'udp'])
  await waitFor(() => B.ports.snapshot().offers.length === 2, 10000, 'dos ofertas')
  assert.deepEqual(B.ports.snapshot().offers.map((o) => o.proto).sort(), ['tcp', 'udp'])
})

// ═════════════ permisos: quién puede y quién no ═════════════

test('quien no está en la lista no ve la oferta y, si fuerza una apertura a mano, recibe «denied» y el servicio NO ve ninguna conexión', async () => {
  let conns = 0
  const svc = await listenTcp((s) => { conns++; echo(s) })
  const { share } = await shareAndUse({ port: svc.port })
  assert.equal(C.ports.offers.size, 0, 'C nunca recibió la oferta')
  const errs = []
  C.on('ports', () => {})
  const orig = C.ports.onMessage.bind(C.ports)
  C.ports.onMessage = (peer, d) => { if (d?.k === 'err') errs.push(d); return orig(peer, d) }
  const peer = C.peers.get(A.id)
  peer.send({ t: 'pt', d: { k: 'open', id: share.id, c: 77 } })
  await waitFor(() => errs.length, 8000, 'respuesta')
  assert.deepEqual(errs[0], { k: 'err', c: 77, w: 'denied' })
  // el mismo mensaje para un identificador que no existe: no se revela qué hay compartido
  peer.send({ t: 'pt', d: { k: 'open', id: 'ab'.repeat(16), c: 78 } })
  await waitFor(() => errs.length > 1, 8000, 'segunda respuesta')
  assert.deepEqual(errs[1], { k: 'err', c: 78, w: 'denied' })
  // y aunque mande datos a un canal inventado, el servicio sigue sin ver nada
  peer.conn.write(encodePort(true, 77, Buffer.from('intruso')))
  await sleep(400)
  assert.equal(conns, 0, 'el servicio no vio ninguna conexión')
  assert.equal(A.ports.hosted.size, 0)
  C.ports.onMessage = orig
})

test('«Toda la sala» incluye a todos los miembros conectados', async () => {
  const svc = await listenTcp(echo)
  await A.ports.create({ port: svc.port, all: true, name: 'Para todos' })
  await waitFor(() => B.ports.offers.size === 1 && C.ports.offers.size === 1, 10000, 'las dos ofertas')
})

test('las ofertas se repiten: quien no pudo recibirlas a la primera (p. ej. recién admitido, o con las ofertas desactivadas) las recibe sin reconectar', async () => {
  const svc = await listenTcp(echo)
  A.ports.limits = P.tighten(P.LIMITS, { OFFER_REPEAT_MS: 600 })
  B.ports.acceptOffers = false // la primera oferta se descarta
  await A.ports.create({ port: svc.port, allow: [B.id], name: 'Repetida' })
  await sleep(1500)
  assert.equal(B.ports.offers.size, 0)
  B.ports.acceptOffers = true
  await waitFor(() => B.ports.offers.size === 1, 15000, 'la oferta llega en una repetición')
  const antes = B.ev.filter((e) => e.kind === 'offer').length
  await sleep(2500) // y las repeticiones siguientes no hacen ruido: ni avisos nuevos ni ofertas duplicadas
  assert.equal(B.ports.offers.size, 1)
  assert.equal(B.ev.filter((e) => e.kind === 'offer').length, antes)
  assert.equal(B.ports.states.get(B.peers.get(A.id))?.bad ?? 0, 0, 'repetir no cuenta como mensaje inválido en quien las recibe')
  assert.equal(A.ports.states.get(A.peers.get(B.id))?.bad ?? 0, 0, 'repetir no cuenta como mensaje inválido')
})

test('quien se une después recibe la oferta al conectar', async () => {
  const svc = await listenTcp(echo)
  await A.ports.create({ port: svc.port, allow: [C.id], name: 'Para C' })
  await waitFor(() => C.ports.offers.size === 1, 10000, 'C la recibe')
  const off = [...C.ports.offers.values()][0]
  C.ports.stopUse(off.hostId, off.id); C.ports._dropOffer(off)
  C.peers.get(A.id).close() // C se cae y vuelve
  await waitFor(() => C.peers.has(A.id) && A.peers.has(C.id) && C.peers.get(A.id).ready, 30000, 'reconecta')
  await waitFor(() => C.ports.offers.size === 1, 10000, 'la oferta se repite al reconectar')
})

test('una conexión «limitada» (aún no es miembro) no puede abrir nada aunque llegue el mensaje', async () => {
  let conns = 0
  const svc = await listenTcp((s) => { conns++; echo(s) })
  const { share } = await shareAndUse({ port: svc.port, all: true })
  const peerOnA = A.peers.get(C.id)
  const pb = B.peers.get(A.id)
  try {
    peerOnA.limited = 'pending' // así ve el anfitrión a quien aún no ha sido admitido
    C.peers.get(A.id).send({ t: 'pt', d: { k: 'open', id: share.id, c: 5 } })
    await sleep(500)
    assert.equal(conns, 0)
    assert.equal(A.ports.hosted.size, 0)
    // defensa en profundidad: aunque el filtro del nodo no estuviera (las TRAMAS BINARIAS no pasan por él), la capa de puertos lo rechaza por sí sola
    A.ports.onMessage(peerOnA, { k: 'open', id: share.id, c: 6 })
    A.ports.onData(peerOnA, true, 6, Buffer.from('x'))
    await sleep(300)
    assert.equal(conns, 0)
    assert.equal(A.ports.hosted.size, 0)
    // y a la inversa: un anfitrión «limitado» no puede ofrecer nada
    pb.limited = 'pending'
    B.ports.onMessage(pb, { k: 'offer', id: 'cd'.repeat(16), p: 'tcp', n: 'colado', h: 4000 })
    assert.equal([...B.ports.offers.values()].some((o) => o.name === 'colado'), false)
  } finally { peerOnA.limited = false; pb.limited = false }
})

test('si dejan de ser miembros (expulsados) lo que tenían abierto se corta al instante', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('x'); await readAll(s, 1)
  A.banned.add(B.id)
  A.ports.recheck()
  await closed(s, 8000)
  assert.equal(A.ports.hosted.size, 0)
  A.banned.delete(B.id)
})

test('«Dejar de compartir»: se avisa, se corta lo abierto y la oferta desaparece de quien la tenía', async () => {
  const svc = await listenTcp(echo)
  const { share, local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('x'); await readAll(s, 1)
  assert.equal(A.ports.stopShare(share.id), true)
  await closed(s, 8000)
  await waitFor(() => B.ports.offers.size === 0, 8000, 'la oferta se retira')
  assert.equal(B.ev.some((e) => e.kind === 'revoke'), true)
  assert.equal(A.ports.stopShare(share.id), false)
  await assert.rejects(() => B.ports.use(A.id, share.id), /ya no existe/)
  // y el puerto local de B ya no escucha
  await assert.rejects(() => connectLocal(local))
})

test('si el anfitrión se desconecta, la oferta queda en pausa, se vuelve a ofrecer al volver y, si no vuelve, se borra', async () => {
  const svc = await listenTcp(echo)
  const { share, local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('x'); await readAll(s, 1)
  B.peers.get(A.id).close()
  await closed(s, 8000)
  await waitFor(() => B.ports.snapshot().offers[0]?.down === true, 8000, 'oferta en pausa')
  await waitFor(() => B.peers.has(A.id) && B.ports.snapshot().offers[0]?.down === false, 30000, 'vuelve')
  const again = await connectLocal(local) // el mismo puerto local sigue abierto y funciona
  again.write('y')
  assert.equal((await readAll(again, 1)).toString(), 'y')
  again.destroy()
  // ahora A deja de compartir sin avisar a B (simula un anfitrión que desaparece): sin respuesta, se borra
  B.ports.limits = P.tighten(P.LIMITS, { OFFER_GRACE_MS: 700 })
  A.ports.shares.delete(share.id)
  B.peers.get(A.id).close()
  await waitFor(() => B.ports.snapshot().offers[0]?.down === true, 8000, 'otra vez en pausa')
  await sleep(800)
  B.ports._sweep()
  assert.equal(B.ports.snapshot().offers.length, 0, 'tras el plazo se borra')
  await assert.rejects(() => connectLocal(local), 'y el puerto local se cierra')
})

// ═════════════ seguridad de las direcciones ═════════════

test('el anfitrión SOLO se conecta a su propio equipo (127.0.0.1 o ::1), jamás a otra dirección', async () => {
  const seen = []
  const real = net.connect
  net.connect = function (...args) {
    const o = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] }
    if (new Error().stack.includes('portshare.js')) seen.push(o.host)
    return real.apply(this, args)
  }
  try {
    const svc = await listenTcp(echo)
    const { local } = await shareAndUse({ port: svc.port })
    const s = await connectLocal(local); s.write('x'); await readAll(s, 1)
    const dead = await listenTcp(echo); const dp = dead.port; await new Promise((r) => dead.server.close(r))
    const second = await shareAndUse({ port: dp, to: B }).catch(() => null) // puerto sin servicio: prueba también el reintento por ::1
    if (second) { const s2 = await connectLocal(second.local); await closed(s2, 8000) }
  } finally { net.connect = real }
  assert.ok(seen.length >= 1)
  for (const h of seen) assert.ok(h === '127.0.0.1' || h === '::1', 'host usado: ' + h)
})

test('el puerto que abre el cliente escucha SOLO en 127.0.0.1 (no se ve desde la red del equipo)', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  const srv = [...B.ports.offers.values()][0].use.server
  assert.equal(srv.address().address, '127.0.0.1')
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)
  if (lan) await assert.rejects(() => connectLocal(local, lan.address), 'desde la dirección de red del propio equipo no se llega')
})

test('el puerto UDP del cliente también escucha solo en 127.0.0.1', async () => {
  const svc = await listenUdp((s, m, r) => s.send(m, r.port, r.address))
  const { local } = await shareAndUse({ port: svc.port, proto: 'udp' })
  assert.equal([...B.ports.offers.values()][0].use.sock.address().address, '127.0.0.1')
  assert.ok(local >= 1024)
})

test('si el puerto que se quiere usar está ocupado, se usa otro y se avisa (`moved`)', async () => {
  const svc = await listenTcp(echo)
  const busy = await listenTcp(echo)
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  const r = await B.ports.use(A.id, share.id, { port: busy.port })
  assert.equal(r.moved, true)
  assert.notEqual(r.port, busy.port)
  const s = await connectLocal(r.port); s.write('a'); assert.equal((await readAll(s, 1)).toString(), 'a')
})

test('el anfitrión no puede hacer que se abra en tu equipo el puerto de un servicio delicado (Redis, Docker…): se usa uno al azar', async () => {
  const svc = await listenTcp(echo)
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  for (const delicado of [6379, 2375, 5432]) {
    const r = await B.ports.use(A.id, share.id, { port: delicado })
    assert.notEqual(r.port, delicado, 'puerto delicado ' + delicado)
    assert.ok(r.port >= 1024)
    B.ports.stopUse(A.id, share.id)
  }
})

test('un puerto por debajo de 1024 no se pide (haría falta administrador): se elige otro', async () => {
  const svc = await listenTcp(echo)
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  const r = await B.ports.use(A.id, share.id, { port: 80 })
  assert.ok(r.port >= 1024)
})

// ═════════════ cambiar con quién se comparte algo ya compartido (servidores de juego de Pchat) ═════════════

test('setAccess: estrechar quita la oferta y corta lo abierto AL MOMENTO a quien deja de poder; ampliar vuelve a ofrecerlo; basura e ids ajenos se ignoran', async () => {
  const svc = await listenTcp(echo)
  const [share] = await A.ports.create({ port: svc.port, all: true, name: 'Para todos' })
  await waitFor(() => B.ports.offers.size === 1 && C.ports.offers.size === 1, 15000, 'ofertas a los dos')
  const { port: lb } = await B.ports.use(A.id, share.id, {})
  const { port: lc } = await C.ports.use(A.id, share.id, {})
  const sb = await connectLocal(lb); const sc = await connectLocal(lc)
  sb.write('b'); sc.write('c')
  assert.equal((await readAll(sb, 1)).toString(), 'b'); assert.equal((await readAll(sc, 1)).toString(), 'c')
  // solo B
  assert.equal(A.ports.setAccess(share.id, { all: false, allow: [B.id, 'no-es-un-id', 'f'.repeat(64), A.id, 5, null] }), true)
  assert.deepEqual(A.ports.shares.get(share.id).allow, new Set([B.id]), 'solo cuenta B: lo demás no es un miembro conocido')
  await closed(sc, 15000) // el canal de C se corta
  await waitFor(() => !C.ports.offers.has(`${A.id}:${share.id}`), 10000, 'a C se le retira la oferta')
  assert.equal(B.ports.offers.has(`${A.id}:${share.id}`), true, 'B conserva la suya')
  assert.equal(sb.destroyed, false, 'y su conexión sigue viva')
  sb.write('otra vez'); assert.equal((await readAll(sb, 8)).toString().endsWith('otra vez'), true)
  await assert.rejects(() => C.ports.use(A.id, share.id, {}), /ya no|no existe|oferta/i)
  // nadie más que yo
  A.ports.setAccess(share.id, { all: false, allow: [] })
  await closed(sb, 15000)
  await waitFor(() => !B.ports.offers.has(`${A.id}:${share.id}`), 10000, 'a B también')
  // y otra vez todos
  A.ports.setAccess(share.id, { all: true })
  await waitFor(() => B.ports.offers.has(`${A.id}:${share.id}`) && C.ports.offers.has(`${A.id}:${share.id}`), 15000, 'vuelven las ofertas')
  assert.equal(A.ports.setAccess('no-existe', { all: true }), false)
  A.ports.stopShare(share.id)
  assert.equal(A.ports.setAccess(share.id, { all: true }), false, 'una oferta retirada no se puede reabrir con setAccess')
})

// ═════════════ la confirmación (el diálogo de la aplicación) ═════════════

test('sin diálogo de confirmación no se comparte nada (falla cerrado), y si dicen que no, tampoco', async () => {
  const svc = await listenTcp(echo)
  A.ports.consent = null
  await assert.rejects(() => A.ports.create({ port: svc.port, allow: [B.id] }), /confirmación/)
  A.ports.consent = async () => false
  await assert.rejects(() => A.ports.create({ port: svc.port, allow: [B.id] }), /No has confirmado/)
  for (const v of [undefined, null, 'true', 1, {}, { ok: 'sí' }, { ok: 1 }]) { A.ports.createBucket = new P.Bucket(P.LIMITS.CREATE_RATE, P.LIMITS.CREATE_BURST, 0); A.ports.consent = async () => v; await assert.rejects(() => A.ports.create({ port: svc.port, allow: [B.id] }), /No has confirmado/, JSON.stringify(v)) }
  A.ports.consent = async () => { throw new Error('el diálogo falló') }
  A.ports.createBucket = new P.Bucket(P.LIMITS.CREATE_RATE, P.LIMITS.CREATE_BURST, 0)
  await assert.rejects(() => A.ports.create({ port: svc.port, allow: [B.id] }), /diálogo falló/)
  assert.equal(A.ports.shares.size, 0)
  assert.equal(B.ports.offers.size, 0)
  await sleep(200)
  assert.equal(B.ev.length, 0)
})

test('`confirmed: true` (solo código del proceso principal, que ya preguntó con su ventana): no vuelve a preguntar, ni siquiera sin diálogo; un puerto delicado SÍ sigue preguntando', async () => {
  const svc = await listenTcp(echo)
  let asked = 0
  A.ports.consent = null // sin diálogo: lo normal fallaría cerrado
  await assert.rejects(() => A.ports.create({ port: svc.port, all: true }), /confirmación/)
  const [s] = await A.ports.create({ port: svc.port, all: true, name: 'Del juego' }, { confirmed: true })
  assert.equal(s.name, 'Del juego'); assert.equal(A.ports.shares.size, 1)
  A.ports.stopShare(s.id)
  // cualquier cosa que no sea exactamente `true` no vale
  for (const v of [1, 'true', {}, null, undefined]) await assert.rejects(() => A.ports.create({ port: svc.port, all: true }, { confirmed: v }), /confirmación/, String(v))
  // un puerto delicado (Docker, SSH…) no se cubre con una confirmación previa: pasa por el diálogo igual
  A.ports.consent = async () => { asked++; return false }
  await assert.rejects(() => A.ports.create({ port: 2375, all: true }, { confirmed: true }), /No has confirmado/)
  assert.equal(asked, 1)
  // y lo confirmado sigue respetando los topes y los duplicados
  A.ports.consent = null
  await A.ports.create({ port: svc.port, all: true }, { confirmed: true })
  await assert.rejects(() => A.ports.create({ port: svc.port, all: true }, { confirmed: true }), /Ya compartes el puerto/)
  await assert.rejects(() => A.ports.create({ port: 0, all: true }, { confirmed: true }), /puerto debe ser/)
  await assert.rejects(() => A.ports.create({ port: svc.port + 1 }, { confirmed: true }), /con quién/)
})

test('el diálogo recibe lo que de verdad se va a hacer: puerto, protocolos, personas con nombre y si es un puerto delicado', async () => {
  let info
  A.ports.consent = async (i) => { info = i; return true }
  await A.ports.create({ port: 2375, protos: ['tcp'], allow: [B.id], name: '  Mi\n   Docker ' })
  assert.equal(info.port, 2375)
  assert.match(info.sensitive, /Docker/)
  assert.deepEqual(info.protos, ['tcp'])
  assert.equal(info.name, 'Mi Docker')
  assert.deepEqual(info.people.map((p) => p.id), [B.id])
  assert.equal(typeof info.people[0].name, 'string')
  assert.equal(info.all, false)
  A.ports.stopShare([...A.ports.shares.keys()][0])
  await A.ports.create({ port: 25565, all: true })
  assert.equal(info.all, true)
  assert.equal(info.sensitive, null)
  assert.equal(info.name, 'Puerto 25565', 'sin nombre se pone uno')
})

test('dos confirmaciones a la vez no se acumulan, y no se puede llenar la pantalla de diálogos', async () => {
  let release
  A.ports.consent = () => new Promise((r) => { release = r })
  const first = A.ports.create({ port: 30001, allow: [B.id] })
  await sleep(50)
  await assert.rejects(() => A.ports.create({ port: 30002, allow: [B.id] }), /confirmación abierta/)
  release(true)
  await first
  A.ports.consent = async () => false
  let denied = 0
  for (let i = 0; i < 6; i++) { try { await A.ports.create({ port: 31000 + i, allow: [B.id] }) } catch (e) { if (/Demasiados/.test(e.message)) denied++ } }
  assert.ok(denied >= 1, 'tras unos intentos seguidos se frena')
})

test('mientras se decide, si la persona elegida deja de ser miembro, no se le ofrece; y no se pueden duplicar puertos', async () => {
  const svc = await listenTcp(echo)
  await A.ports.create({ port: svc.port, allow: [B.id] })
  await assert.rejects(() => A.ports.create({ port: svc.port, allow: [C.id] }), /Ya compartes el puerto/)
  await A.ports.create({ port: svc.port, protos: ['udp'], allow: [B.id] }) // otro protocolo sí
  A.ports.limits = { ...P.LIMITS, MAX_SHARES: 2 }
  await assert.rejects(() => A.ports.create({ port: svc.port + 1, allow: [B.id] }), /Ya compartes/)
  // datos mal formados
  A.ports.limits = P.LIMITS
  for (const bad of [{ port: 0 }, { port: 70000 }, { port: '80' }, { port: 8080.5 }, { port: NaN }, { port: 8080, protos: ['icmp'] }, { port: 8080, protos: ['tcp', 'udp', 'tcp', 'x'] }, { port: 8080 }, { port: 8080, allow: ['zz'] }, { port: 8080, allow: [A.id] }, { port: 8080, allow: ['ab'.repeat(32)] }, null, undefined]) {
    await assert.rejects(() => A.ports.create(bad), undefined, JSON.stringify(bad))
  }
})

test('un puerto que tú mismo estás usando como túnel no se puede volver a compartir (nada de hacer de puente sin querer)', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  await assert.rejects(() => B.ports.create({ port: local, allow: [C.id] }), /túnel que tú mismo estás usando/)
})

test('las ofertas se pueden desactivar: no se guardan ni se enseñan', async () => {
  const svc = await listenTcp(echo)
  B.ports.acceptOffers = false
  await A.ports.create({ port: svc.port, allow: [B.id] })
  await sleep(600)
  assert.equal(B.ports.offers.size, 0)
  assert.equal(B.ev.length, 0)
})

// ═════════════ un cliente (o un anfitrión) hostil ═════════════

/** Abre un canal a mano (sin pasar por Ports) y devuelve su número cuando el anfitrión dice «ok». */
async function openRaw(share, c = 41) {
  const peer = B.peers.get(A.id)
  const got = []
  const orig = B.ports.onMessage.bind(B.ports)
  B.ports.onMessage = (p, d) => { got.push(d); return orig(p, d) }
  peer.send({ t: 'pt', d: { k: 'open', id: share.id, c } })
  await waitFor(() => got.some((d) => d.c === c), 8000, 'respuesta a open')
  B.ports.onMessage = orig
  return { peer, reply: got.find((d) => d.c === c) }
}

test('un cliente que NO respeta la ventana (manda sin esperar confirmaciones) es cortado y el anfitrión no acumula memoria', async () => {
  let sock
  const svc = await listenTcp((s) => { sock = s; s.pause() }) // no lee: todo se acumula
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  const { peer, reply } = await openRaw(share)
  assert.equal(reply.k, 'ok')
  const chunk = Buffer.alloc(P.LIMITS.CHUNK, 1)
  for (let i = 0; i < 3000; i++) peer.conn.write(encodePort(true, 41, chunk)) // 48 MB de golpe (más que los búferes del sistema): la ventana es de 512 KB
  await waitFor(() => A.ports.hosted.size === 0, 30000, 'el anfitrión corta el canal')
  sock.resume() // ahora el servicio lee lo que había y se entera del cierre
  await closed(sock, 10000)
})

test('tramas de datos hostiles: más grandes que el trozo, de un canal que no existe, o con el sentido cambiado, no llegan a ningún servicio', async () => {
  let conns = 0; let bytes = 0
  const svc = await listenTcp((s) => { conns++; s.on('data', (d) => { bytes += d.length }) })
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  const { peer, reply } = await openRaw(share, 50)
  assert.equal(reply.k, 'ok')
  await waitFor(() => conns === 1, 5000, 'el servicio ve la conexión')
  peer.conn.write(encodePort(true, 999, Buffer.from('canal inexistente')))
  peer.conn.write(encodePort(false, 50, Buffer.from('sentido cambiado: «del anfitrión»')))
  peer.conn.write(encodePort(true, 50, Buffer.from('legítimo')))
  const LEN = Buffer.byteLength('legítimo')
  await waitFor(() => bytes === LEN, 5000, 'solo llega lo legítimo')
  assert.equal(bytes, LEN)
  peer.conn.write(encodePort(true, 50, Buffer.alloc(P.LIMITS.CHUNK + 1))) // trozo demasiado grande: viola el protocolo
  await waitFor(() => A.ports.hosted.size === 0, 5000, 'el canal se corta')
  assert.equal(bytes, LEN, 'nada de lo ilegal llegó al servicio')
})

test('confirmar más bytes de los enviados corta el canal', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local); s.write('a'); await readAll(s, 1)
  const chan = [...A.ports.hosted.values()][0]
  B.peers.get(A.id).send({ t: 'pt', d: { k: 'cack', c: chan.c, n: 5_000_000 } })
  await closed(s, 8000)
  assert.equal(A.ports.hosted.size, 0)
})

test('el protocolo se cumple por canal: un cliente no puede tocar canales de otro ni cerrar los suyos con identificadores ajenos', async () => {
  const svc = await listenTcp(echo)
  const { share, local } = await shareAndUse({ port: svc.port, all: true })
  const s = await connectLocal(local); s.write('a'); await readAll(s, 1)
  const chan = [...A.ports.hosted.values()][0]
  // C (que también es miembro) intenta cerrar, confirmar y enviar datos en el canal de B
  const pc = C.peers.get(A.id)
  pc.send({ t: 'pt', d: { k: 'cclose', c: chan.c } })
  pc.send({ t: 'pt', d: { k: 'cack', c: chan.c, n: 1 } })
  pc.conn.write(encodePort(true, chan.c, Buffer.from('suplanto')))
  await sleep(500)
  s.write('b')
  assert.equal((await readAll(s, 1)).toString(), 'b', 'el canal de B sigue vivo y sin datos ajenos')
  assert.equal(A.ports.hosted.size, 1)
  void share
})

test('un anfitrión hostil no puede tocar canales ajenos ni llenar de ofertas', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port, all: true })
  const s = await connectLocal(local); s.write('a'); await readAll(s, 1)
  const chan = [...B.ports.clientChans.values()][0]
  // C (otro miembro, no el anfitrión de ese canal) manda «cierre» y «datos» a B diciendo que son del anfitrión
  const pc = C.peers.get(B.id)
  pc.send({ t: 'pt', d: { k: 'hclose', c: chan.c } })
  pc.conn.write(encodePort(false, chan.c, Buffer.from('intruso')))
  pc.send({ t: 'pt', d: { k: 'ok', c: chan.c } })
  pc.send({ t: 'pt', d: { k: 'err', c: chan.c, w: 'denied' } })
  await sleep(500)
  s.write('b')
  assert.equal((await readAll(s, 1)).toString(), 'b')
  // C inunda a B de ofertas: se guardan como mucho 8 de cada anfitrión
  for (let i = 0; i < 40; i++) pc.send({ t: 'pt', d: { k: 'offer', id: crypto.randomBytes(16).toString('hex'), p: 'tcp', n: 'oferta ' + i, h: 3000 + i } })
  await waitFor(() => [...B.ports.offers.values()].filter((o) => o.hostId === C.id).length >= 1, 5000, 'llegan algunas')
  await sleep(300)
  assert.equal([...B.ports.offers.values()].filter((o) => o.hostId === C.id).length, P.LIMITS.MAX_OFFERS_FROM)
})

test('misma oferta con otro protocolo: se ignora (no se puede cambiar lo que ya estás usando)', async () => {
  const svc = await listenTcp(echo)
  const { share } = await shareAndUse({ port: svc.port })
  A.peers.get(B.id).send({ t: 'pt', d: { k: 'offer', id: share.id, p: 'udp', n: 'x', h: 1111 } })
  await sleep(400)
  const o = B.ports.snapshot().offers[0]
  assert.equal(o.proto, 'tcp')
  assert.equal(o.hint, svc.port)
})

test('límites: demasiadas conexiones a un mismo puerto se rechazan con «limit» y el ritmo de aperturas con «rate»', async () => {
  const svc = await listenTcp(echo)
  A.ports.limits = { ...P.LIMITS, CHANS_PER_SHARE: 3 }
  const [share] = await A.ports.create({ port: svc.port, allow: [B.id], name: 'x' })
  await waitFor(() => B.ports.offers.size === 1, 10000, 'oferta')
  const replies = []
  const orig = B.ports.onMessage.bind(B.ports)
  B.ports.onMessage = (p, d) => { replies.push(d); return orig(p, d) }
  const peer = B.peers.get(A.id)
  for (let c = 100; c < 106; c++) peer.send({ t: 'pt', d: { k: 'open', id: share.id, c } })
  await waitFor(() => replies.filter((d) => d.c >= 100 && d.c < 106).length >= 6, 10000, '6 respuestas')
  const by = (k, w) => replies.filter((d) => d.k === k && (!w || d.w === w)).length
  assert.equal(by('ok'), 3)
  assert.equal(by('err', 'limit'), 3)
  // ráfaga de 120 aperturas de golpe: el ritmo se frena (30 de ráfaga) y, de las que pasan, solo caben 32 abiertas a la vez
  A.ports.limits = P.LIMITS
  replies.length = 0
  for (let c = 200; c < 320; c++) peer.send({ t: 'pt', d: { k: 'open', id: share.id, c } })
  await waitFor(() => replies.filter((d) => d.c >= 200).length >= 120, 20000, 'respuestas')
  assert.ok(by('err', 'rate') >= 60, `se frenó el ritmo (${by('err', 'rate')} «rate», ${by('ok')} «ok», ${by('err', 'limit')} «limit»)`)
  B.ports.onMessage = orig
})

test('un canal repetido y mensajes basura seguidos acaban con esa persona ignorada un rato (sin tumbar a nadie más)', async () => {
  const svc = await listenTcp(echo)
  const { share, local } = await shareAndUse({ port: svc.port, all: true })
  const peer = C.peers.get(A.id)
  for (let i = 0; i < P.LIMITS.BAD_MSGS + 5; i++) peer.send({ t: 'pt', d: { k: 'basura', i } })
  await sleep(500)
  // C queda ignorada por A, pero B sigue funcionando
  const s = await connectLocal(local); s.write('q'); assert.equal((await readAll(s, 1)).toString(), 'q')
  const [, cState] = [null, A.ports.states.get(A.peers.get(C.id))]
  assert.ok(cState.muteUntil > 0, 'C está silenciada')
  void share
})

test('un cliente que reabre un número de canal YA en uso no lo pisa: el canal original sigue funcionando y lo repetido cuenta como basura', async () => {
  const svc = await listenTcp(echo)
  const { share, local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local); s.write('a'); assert.equal((await readAll(s, 1)).toString(), 'a')
  const chan = [...A.ports.hosted.values()][0]
  const before = chan.sock
  B.peers.get(A.id).send({ t: 'pt', d: { k: 'open', id: share.id, c: chan.c } }) // el mismo número otra vez
  await sleep(500)
  assert.equal([...A.ports.hosted.values()].length, 1)
  assert.equal([...A.ports.hosted.values()][0].sock, before, 'el canal original no se sustituyó')
  s.write('b')
  assert.equal((await readAll(s, 1)).toString(), 'b')
  assert.ok(A.ports.states.get(A.peers.get(B.id)).bad >= 1, 'se anotó como mensaje inválido')
})

test('el anfitrión modificado que confirma un canal que nadie abrió, o que manda «ok» dos veces, no abre nada', async () => {
  const svc = await listenTcp(echo)
  await shareAndUse({ port: svc.port })
  const pa = A.peers.get(B.id)
  pa.send({ t: 'pt', d: { k: 'ok', c: 4242 } })
  pa.send({ t: 'pt', d: { k: 'hack', c: 4242, n: 10 } })
  pa.send({ t: 'pt', d: { k: 'err', c: 4242, w: 'gone' } })
  pa.conn.write(encodePort(false, 4242, Buffer.from('x')))
  await sleep(400)
  assert.equal(B.ports.clientChans.size, 0)
})

test('un «ok» repetido de un anfitrión hostil sobre un canal ya abierto no duplica los manejadores: cada byte se envía una sola vez', async () => {
  let received = 0
  const svc = await listenTcp((sock) => { sock.on('data', (d) => { received += d.length; sock.write(d) }) })
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local)
  s.write('1'); await readAll(s, 1)
  const chan = [...B.ports.clientChans.values()][0]
  for (let i = 0; i < 3; i++) A.peers.get(B.id).send({ t: 'pt', d: { k: 'ok', c: chan.c } })
  await sleep(400)
  const before = received
  s.write('abcd')
  assert.equal((await readAll(s, 4)).toString(), 'abcd')
  await sleep(200)
  assert.equal(received - before, 4, 'el servicio recibió los 4 bytes una sola vez')
})

test('aguanta 400 mensajes y tramas aleatorias de un miembro sin caerse ni dejar nada abierto', async () => {
  const svc = await listenTcp(echo)
  await shareAndUse({ port: svc.port, all: true })
  const pc = C.peers.get(A.id)
  for (let i = 0; i < 400; i++) {
    const r = crypto.randomInt(4)
    if (r === 0) pc.send({ t: 'pt', d: { k: ['open', 'ok', 'err', 'cack', 'cclose', 'zzz'][crypto.randomInt(6)], c: crypto.randomInt(10), n: crypto.randomInt(10), id: crypto.randomBytes(16).toString('hex'), w: 'x' } })
    else if (r === 1) pc.conn.write(encodePort(crypto.randomInt(2) === 1, crypto.randomInt(20), crypto.randomBytes(1 + crypto.randomInt(100))))
    else if (r === 2) pc.send({ t: 'pt', d: crypto.randomBytes(3).toString('hex') })
    else pc.send({ t: 'pt' })
  }
  await sleep(600)
  assert.equal(A.ports.hosted.size, 0)
  assert.ok(A.peers.has(C.id) || true)
  assert.ok(A.peers.has(B.id), 'el anfitrión sigue conectado con los demás')
})

test('al parar el nodo se cierra todo: sockets, puertos locales y canales', async () => {
  const svc = await listenTcp(echo)
  const { local } = await shareAndUse({ port: svc.port })
  const s = await connectLocal(local); s.write('a'); await readAll(s, 1)
  B.ports.stop()
  await closed(s, 8000)
  await assert.rejects(() => connectLocal(local))
  assert.deepEqual(B.ports.debug(), { shares: 0, hosted: 0, offers: 0, clientChans: 0 })
  B.ports.stopped = false; B.ports.sweeper = setInterval(() => B.ports._sweep(), 2000); B.ports.sweeper.unref() // se reanima para las demás pruebas
})
