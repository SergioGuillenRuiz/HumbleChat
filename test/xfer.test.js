'use strict'
// Envío directo de archivos grandes: oferta, aceptación, datos directos con comprobación, y nada en el historial salvo un aviso.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { safeName, uniquePath } = require('../src/core/xfer')
const { encodeXfer, Decoder } = require('../src/core/frames')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-xfer-'))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 40)) } throw new Error('timeout esperando: ' + what) }
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

let testnet
const nodes = []
async function trio() {
  const key = crypto.randomBytes(32).toString('hex')
  const out = []
  for (let i = 0; i < 3; i++) {
    const n = new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
    n.downloads = tmp()
    n.xfer.dir = () => n.downloads
    n.events = []
    n.on('xfer', (ev) => n.events.push(ev))
    await n.start()
    out.push(n)
    nodes.push(n)
  }
  await waitFor(() => out.every((n) => out.every((m) => m === n || n.peers.has(m.id))), 40000, 'malla completa')
  return out
}
const last = (n, id, kind) => [...n.events].reverse().find((e) => e.id === id && (!kind || e.kind === kind))

test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const n of nodes.splice(0)) await n.stop().catch(() => {}) })
test.after(async () => { await testnet.destroy() })

test('nombres seguros, nombres únicos y tramas con desplazamientos de más de 4 GB', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd')
  assert.equal(safeName('C:\\Users\\x\\evil.exe'), 'evil.exe')
  assert.equal(safeName('a<b>:c|d?.txt'), 'abcd.txt')
  assert.equal(safeName('  ..  '), 'archivo')
  assert.equal(safeName('con.txt'), '_con.txt', 'nombres reservados de Windows')
  assert.equal(safeName('x'.repeat(300)).length, 120)
  const d = tmp()
  fs.writeFileSync(path.join(d, 'f.zip'), 'x')
  assert.equal(path.basename(uniquePath(d, 'f.zip')), 'f (1).zip')
  fs.writeFileSync(path.join(d, 'f (1).zip'), 'x')
  assert.equal(path.basename(uniquePath(d, 'f.zip')), 'f (2).zip')
  assert.equal(path.basename(uniquePath(d, 'otro.zip')), 'otro.zip')
  // una trama de datos con un desplazamiento de 6 GB
  const got = []
  const dec = new Decoder(() => {}, () => {}, (e) => { throw e }, null, (id, off, data) => got.push([id, off, data.length]))
  dec.push(encodeXfer('ab'.repeat(32), 6 * 1024 ** 3, Buffer.alloc(10)))
  assert.deepEqual(got, [['ab'.repeat(32), 6 * 1024 ** 3, 10]])
})

test('se ofrece a quien se elija: quien acepta lo recibe directo y comprobado, quien rechaza no recibe nada, y en la sala solo queda un aviso', async () => {
  const [a, b, c] = await trio()
  const dir = tmp()
  const data = crypto.randomBytes(5 * 1024 * 1024 + 123)
  const file = path.join(dir, 'vídeo grande.mp4')
  fs.writeFileSync(file, data)
  const r = a.sendDirect({ to: [b.id, c.id], file, ch: 'general' })
  assert.deepEqual([r.name, r.size], ['vídeo grande.mp4', data.length])
  // el aviso corto en la sala, y nada más
  const aviso = a.history('general', { limit: 5 }).find((e) => e.text.includes('envío directo'))
  assert.ok(aviso, 'hay un aviso en la sala')
  assert.match(aviso.text, /envía «vídeo grande\.mp4» \(5\.\d MB\) por envío directo a .*y .*\./)
  await waitFor(() => last(b, r.id, 'offer') && last(c, r.id, 'offer'), 15000, 'les llega la oferta')
  assert.deepEqual([last(b, r.id, 'offer').name, last(b, r.id, 'offer').size, last(b, r.id, 'offer').peer], ['vídeo grande.mp4', data.length, a.id])
  assert.equal(fs.readdirSync(b.downloads).length, 0, 'no se guarda nada hasta aceptar')
  assert.equal(b.xfer.reject(r.id), true)
  assert.equal(c.xfer.accept(r.id), true)
  await waitFor(() => last(c, r.id, 'in')?.state === 'done', 30000, 'C lo recibe')
  const dest = last(c, r.id, 'in').path
  assert.equal(path.dirname(dest), c.downloads, 'directamente en la carpeta de descargas')
  assert.ok(fs.readFileSync(dest).equals(data), 'contenido idéntico')
  assert.deepEqual(fs.readdirSync(c.downloads), ['vídeo grande.mp4'], 'sin restos temporales')
  await waitFor(() => last(a, r.id, 'out') && a.events.filter((e) => e.kind === 'out' && e.id === r.id && e.peer === c.id).some((e) => e.state === 'done'), 15000, 'A sabe que C lo recibió bien')
  assert.ok(a.events.some((e) => e.kind === 'out' && e.peer === b.id && e.state === 'refused'), 'A sabe que B lo rechazó')
  assert.equal(fs.readdirSync(b.downloads).length, 0)
  // no ocupa espacio de adjuntos ni va por la sala
  for (const n of [a, b, c]) assert.deepEqual(n.blobs.list(), [], 'ningún adjunto guardado')
  for (const n of [b, c]) assert.ok(![...n.store.events.values()].some((e) => e.att), 'ni un adjunto en el historial')
  await waitFor(() => [b, c].every((n) => n.history('general', { limit: 5 }).some((e) => e.text.includes('envío directo'))), 15000, 'el aviso llega a todos')
  assert.equal(a.xfer.has(r.id), false, 'terminado: se olvida')
})

test('en un mensaje directo el aviso es un directo (cifrado), y no se puede ofrecer a quien no está conectado', async () => {
  const [a, b] = await trio()
  const file = path.join(tmp(), 'copia.zip')
  fs.writeFileSync(file, crypto.randomBytes(300000))
  const r = a.sendDirect({ to: [b.id], file, dm: b.id })
  const dm = a.dmHistory(b.id, {})
  assert.ok(dm.some((m) => m.text.includes('envío directo') && m.text.includes('copia.zip')))
  assert.ok(![...a.store.events.values()].some((e) => e.t === 'msg' && e.text?.includes('copia.zip')), 'no va a ningún canal')
  await waitFor(() => last(b, r.id, 'offer'), 15000, 'oferta')
  b.xfer.accept(r.id)
  await waitFor(() => last(b, r.id, 'in')?.state === 'done', 20000, 'recibido')
  const fantasma = crypto.randomBytes(32).toString('hex')
  assert.throws(() => a.sendDirect({ to: [fantasma], file, dm: fantasma }), /nadie conectado/)
  assert.throws(() => a.sendDirect({ to: [b.id], file: path.join(tmp(), 'no-existe'), ch: 'general' }), /No se puede leer/)
})

test('si el archivo llega dañado, se descarta y se avisa a los dos lados; cancelar a medias limpia el temporal', async () => {
  const [a, b] = await trio()
  const file = path.join(tmp(), 'datos.bin')
  fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024))
  // el que envía miente en la suma de comprobación
  const peer = a.peers.get(b.id)
  const send = peer.send.bind(peer)
  peer.send = (m) => send(m.t === 'xe' ? { ...m, sha: '00'.repeat(32) } : m)
  const r = a.sendDirect({ to: [b.id], file, ch: 'general' })
  await waitFor(() => last(b, r.id, 'offer'), 15000, 'oferta')
  b.xfer.accept(r.id)
  await waitFor(() => last(b, r.id, 'in')?.state === 'failed', 20000, 'B detecta que llegó mal')
  assert.match(last(b, r.id, 'in').why, /dañado/)
  assert.deepEqual(fs.readdirSync(b.downloads), [], 'no queda ni el archivo ni el temporal')
  await waitFor(() => a.events.some((e) => e.id === r.id && e.state === 'failed'), 15000, 'A se entera')
  peer.send = send
  // cancelar a mitad (archivo grande, sin ocupar disco: dispersa)
  const grande = path.join(tmp(), 'grande.bin')
  fs.closeSync(fs.openSync(grande, 'w')); fs.truncateSync(grande, 150 * 1024 * 1024)
  const r2 = a.sendDirect({ to: [b.id], file: grande, ch: 'general' })
  await waitFor(() => last(b, r2.id, 'offer'), 15000, 'oferta 2')
  b.xfer.accept(r2.id)
  await waitFor(() => (last(b, r2.id, 'in')?.got || 0) > 5 * 1024 * 1024, 30000, 'va por la mitad')
  b.xfer.cancel(r2.id)
  assert.equal(last(b, r2.id, 'in').state, 'cancelled')
  await waitFor(() => a.events.some((e) => e.id === r2.id && e.state === 'cancelled'), 15000, 'A se entera de la cancelación')
  assert.deepEqual(fs.readdirSync(b.downloads), [], 'sin restos')
})

test('lo que no se ha aceptado no se escribe, las ofertas se limitan por persona y los nombres peligrosos se limpian', async () => {
  const [a, b] = await trio()
  const peer = a.peers.get(b.id)
  const id = () => crypto.randomBytes(32).toString('hex')
  // datos sin oferta aceptada: se ignoran
  const suelto = id()
  peer.write(encodeXfer(suelto, 0, Buffer.alloc(1000)))
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(fs.readdirSync(b.downloads), [])
  // ofertas de más
  const ids = Array.from({ length: 8 }, id)
  for (const i of ids) peer.send({ t: 'xo', id: i, name: 'x.bin', size: 100 })
  await waitFor(() => b.events.filter((e) => e.kind === 'offer').length >= 5, 10000, 'llegan las primeras')
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(b.events.filter((e) => e.kind === 'offer').length, 5, 'solo 5 ofertas sin responder por persona')
  // nombre con ruta: se guarda con el nombre limpio, dentro de descargas
  const x = id()
  b.xfer.reject(ids[0])
  peer.send({ t: 'xo', id: x, name: '../../evil.sh', size: 4 })
  await waitFor(() => last(b, x, 'offer'), 10000, 'oferta con nombre peligroso')
  assert.equal(last(b, x, 'offer').name, 'evil.sh')
  // datos de más de lo anunciado: se corta
  b.xfer.accept(x)
  peer.write(encodeXfer(x, 0, Buffer.alloc(50)))
  await waitFor(() => last(b, x, 'in')?.state === 'failed', 10000, 'más datos de los anunciados')
  assert.deepEqual(fs.readdirSync(b.downloads), [])
  // un tamaño absurdo o un id mal formado se ignoran
  const antes = b.events.length
  peer.send({ t: 'xo', id: 'corto', name: 'x', size: 10 })
  peer.send({ t: 'xo', id: id(), name: 'x', size: -5 })
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(b.events.length, antes)
})
