'use strict'
// Espacio para fotos y archivos: presupuesto fijo, qué se libera, miniaturas firmadas y descargas automáticas solo de lo reciente.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { plan, BUDGET } = require('../src/main/storage')
const { Store, cleanEvent } = require('../src/core/store')
const { sign } = require('../src/core/sign')
const { loadIdentity } = require('../src/core/identity')
const { ChatNode } = require('../src/core/node')
const { LIMITS } = require('../src/core/constants')

const GB = 1024 ** 3
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sto-'))
const waitFor = async (fn, ms = 15000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)) } throw new Error('timeout esperando: ' + what) }

test('el presupuesto es de 5 GB para todos y no se libera nada mientras quepa', () => {
  assert.equal(BUDGET, 5 * GB)
  assert.deepEqual(plan([{ key: 'a', bytes: 4 * GB, used: 1, keep: false }]), [])
  assert.deepEqual(plan([{ key: 'a', bytes: 5 * GB, used: 1, keep: false }]), [], 'justo en el límite')
})

test('al pasarse se borra lo que lleva más tiempo sin abrirse, hasta el 80 %, y nunca lo fijado ni los avatares', () => {
  const f = (key, gb, used, keep = false) => ({ key, bytes: gb * GB, used, keep })
  const files = [f('viejo', 2, 100), f('medio', 2, 200), f('fijado', 1, 50, true), f('nuevo', 2, 300)] // 7 GB
  const out = plan(files)
  assert.deepEqual(out, ['viejo', 'medio'], 'primero el menos usado; 7 − 2 − 2 = 3 GB ≤ 4 GB (80 % de 5)')
  assert.ok(!out.includes('fijado'))
  // si lo único que queda está protegido, se para ahí
  assert.deepEqual(plan([f('p1', 3, 1, true), f('p2', 3, 2, true), f('x', 1, 3)]), ['x'])
  // un presupuesto distinto (botón «Liberar espacio» baja a la mitad)
  assert.deepEqual(plan([f('a', 1, 1), f('b', 1, 2), f('c', 1, 3), f('d', 1, 4)], { budget: 2 * GB }), ['a', 'b', 'c'], 'objetivo 1,6 GB')
})

test('la miniatura va firmada con el mensaje y se valida; sin ella el mensaje sigue siendo el mismo de antes', () => {
  const d = tmp()
  const id = loadIdentity(d)
  const att = (th) => ({ h: 'ab'.repeat(32), name: 'foto.webp', mime: 'image/webp', size: 1234, w: 800, ht: 600, ...(th ? { th } : {}) })
  const mk = (n, a) => {
    const ev = { a: id.id, n, ts: 1000 + n, t: 'msg', ch: 'general', text: 'foto', att: [a], sig: '0'.repeat(128) }
    ev.sig = sign(id.keyPair.secretKey, cleanEvent(ev))
    return ev
  }
  const s = new Store(d, null)
  const th = Buffer.from('miniatura de prueba').toString('base64')
  const conTh = mk(1, att(th))
  assert.equal(s.add(conTh), 'new')
  assert.equal(s.events.get(`${id.id}:1`).att[0].th, th)
  assert.equal(s.add(mk(2, att(null))), 'new', 'sin miniatura (versiones anteriores) sigue valiendo')
  const manipulado = mk(3, att(th))
  manipulado.att[0].th = Buffer.from('otra miniatura').toString('base64')
  assert.equal(s.add(manipulado), 'bad', 'cambiar la miniatura rompe la firma')
  assert.equal(s.add(mk(4, att('no es base64!!'))), 'new', 'una miniatura mal formada se descarta, no el mensaje')
  assert.equal(s.events.get(`${id.id}:4`).att[0].th, undefined)
  assert.equal(s.add(mk(5, att('A'.repeat(LIMITS.thumb + 1)))), 'new')
  assert.equal(s.events.get(`${id.id}:5`).att[0].th, undefined, 'demasiado grande: se descarta')
})

test('adjuntos: tope de envío de 25 MB, se siguen aceptando los antiguos de hasta 64 MB, y se pueden listar y liberar', () => {
  assert.equal(LIMITS.blob, 25 * 1024 * 1024)
  assert.equal(LIMITS.blobRecv, 64 * 1024 * 1024)
  const { Blobs } = require('../src/core/blobs')
  const b = new Blobs(tmp(), null)
  assert.throws(() => b.put(Buffer.alloc(LIMITS.blob + 1)), /demasiado grande/)
  assert.ok(b.begin('cd'.repeat(32), 40 * 1024 * 1024, 'x'), 'recibir uno antiguo de 40 MB sí')
  b.abort('cd'.repeat(32))
  assert.equal(b.begin('cd'.repeat(32), LIMITS.blobRecv + 1, 'x'), false)
  const { h } = b.put(crypto.randomBytes(5000))
  const l = b.list()
  assert.deepEqual([l.length, l[0].h, l[0].bytes], [1, h, 5000])
  const antes = l[0].used
  fs.utimesSync(b.path(h), new Date(antes - 100000), new Date(antes - 100000))
  b.touch(h)
  assert.ok(b.list()[0].used > antes - 100000, 'abrirlo lo marca como usado')
  assert.equal(b.remove(h), 5000)
  assert.equal(b.has(h), false)
  assert.equal(b.remove(h), 0)
})

test('nodos reales: un adjunto liberado se vuelve a bajar al pedirlo; lo antiguo y sin espacio no se baja solo; lo fijado y los avatares se protegen', async () => {
  const testnet = await createTestnet(3)
  const key = crypto.randomBytes(32).toString('hex')
  const mk = () => new ChatNode({ dir: tmp(), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
  const nodes = []
  try {
    const a = mk(); const b = mk()
    await a.start(); await b.start(); nodes.push(a, b)
    const img = crypto.randomBytes(30000)
    const att = a.addBlob(img, { name: 'foto.png', mime: 'image/png', w: 100, ht: 100 })
    await waitFor(() => a.peers.has(b.id) && b.peers.has(a.id), 30000, 'se conectan')
    a.send('general', 'con foto', [att])
    await waitFor(() => b.blobs.has(att.h), 15000, 'la foto reciente se baja sola')
    // liberar el original: el mensaje sigue, y se vuelve a bajar cuando se abre
    assert.ok(b.blobs.remove(att.h) > 0)
    assert.equal(b.blobs.has(att.h), false)
    assert.ok(b.history('general', { limit: 5 }).some((e) => e.att?.[0].h === att.h), 'el mensaje y su adjunto siguen en el historial')
    await b.whenBlob(att.h, 20000)
    assert.ok(b.blobs.read(att.h).equals(img), 'al abrirlo se vuelve a pedir a quien lo tenga')
    // sin espacio: no se bajan solos
    b.blobs.remove(att.h)
    b.blobPolicy = () => false
    const img2 = crypto.randomBytes(20000)
    a.send('general', 'otra', [a.addBlob(img2, { name: 'otra.png', mime: 'image/png', w: 50, ht: 50 })])
    await new Promise((r) => setTimeout(r, 2500))
    const h2 = crypto.createHash('sha256').update(img2).digest('hex')
    assert.equal(b.blobs.has(h2), false, 'sin espacio no se baja sola')
    assert.equal(b.blobs.has(att.h), false, 'ni se rebaja lo liberado')
    // lo antiguo (más de 30 días) tampoco se baja solo
    b.blobPolicy = () => true
    assert.equal(b._autoOk(Date.now() - 31 * 24 * 3600 * 1000), false)
    assert.equal(b._autoOk(Date.now() - 2 * 24 * 3600 * 1000), true)
    // protegidos: avatar y adjuntos de mensajes fijados
    const msg = a.history('general', { limit: 5 }).find((e) => e.text === 'con foto')
    assert.equal(a.protectedBlobs().has(att.h), false)
    a.pin(`${msg.a}:${msg.n}`, true)
    assert.equal(a.protectedBlobs().has(att.h), true, 'lo fijado no se libera')
    a.setAvatar(crypto.randomBytes(2000))
    assert.equal(a.protectedBlobs().size, 2, 'ni el avatar')
    a.pin(`${msg.a}:${msg.n}`, false)
    assert.equal(a.protectedBlobs().has(att.h), false, 'al quitar el fijado vuelve a poder liberarse')
  } finally {
    for (const n of nodes) await n.stop().catch(() => {})
    await testnet.destroy()
  }
})
