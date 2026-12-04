'use strict'
// Privacidad de los mensajes directos (auditoría P1): la sala replica el evento, así que ni el destinatario ni la longitud deben verse.
//   · el destinatario va como una etiqueta que solo reconocen los dos extremos (`tag`), no en claro (`to`)
//   · el texto se rellena por tramos de tamaño
//   · lo anterior (directos con `to`) se sigue leyendo
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const sodium = require('sodium-native')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { Store, cleanEvent } = require('../src/core/store')
const { sign, verify } = require('../src/core/sign')
const dmcrypto = require('../src/core/dmcrypto')

const newKey = () => crypto.randomBytes(32).toString('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-dmp-'))
const idOf = (ev) => `${ev.a}:${ev.n}`

async function waitFor(fn, ms = 20000, what = 'condición') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error('timeout esperando: ' + what)
}

function keys() {
  const pk = Buffer.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const sk = Buffer.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_keypair(pk, sk)
  return { pk, sk, id: pk.toString('hex') }
}

let testnet
const nodes = []
async function spawn(key, dir = tmp(), extra = {}) {
  const n = new ChatNode({ dir, groupKey: key, dht: testnet.createNode(), ...extra })
  await n.start()
  nodes.push(n)
  return n
}
test.before(async () => { testnet = await createTestnet(3) })
test.after(async () => {
  for (const n of nodes) await n.stop().catch(() => {})
  await testnet.destroy()
})

test('relleno: mensajes de longitud parecida pesan igual, el relleno no cambia lo que se lee y una versión anterior también lo abre', () => {
  const a = keys()
  const b = keys()
  const largo = (t) => dmcrypto.seal(a.sk, b.id, t, { pad: true }).length
  assert.equal(largo('x'), largo('x'.repeat(150)), 'dentro del mismo tramo, el mismo tamaño')
  assert.ok(largo('x'.repeat(300)) > largo('x'), 'otro tramo, otro tamaño')
  assert.equal(largo('a'), largo('hola, ¿qué tal?'), 'ni siquiera con acentos se nota')
  for (const t of ['x', 'hola ñandú 😀', 'z'.repeat(1500), 'y'.repeat(4000)]) {
    const box = dmcrypto.seal(a.sk, b.id, t, { pad: true })
    assert.equal(dmcrypto.open(b.sk, a.id, box), t, 'se lee exactamente lo escrito (sin espacios de más)')
    assert.equal(dmcrypto.open(a.sk, b.id, box), t, 'y el emisor también')
    assert.ok(box.length <= 12000, 'cabe en lo que admite el almacén')
  }
  // sin `pad` (la clave de sala sellada en el gobierno) no cambia nada
  assert.ok(dmcrypto.seal(a.sk, b.id, 'x').length < largo('x'))
  // lo que no cabe no se rellena más allá del tope (el nodo lo rechaza antes de enviarlo)
  assert.ok(dmcrypto.seal(a.sk, b.id, '€'.repeat(4000), { pad: true }).length > 12000)
})

test('etiqueta: la calculan igual los dos extremos, nadie más la reconoce y cambia en cada mensaje', () => {
  const a = keys()
  const b = keys()
  const c = keys()
  const box = dmcrypto.seal(a.sk, b.id, 'hola', { pad: true })
  const t = dmcrypto.tag(a.sk, b.id, box)
  assert.match(t, /^[0-9a-f]{32}$/)
  assert.equal(dmcrypto.tag(b.sk, a.id, box), t, 'el destinatario obtiene la misma')
  assert.notEqual(dmcrypto.tag(c.sk, a.id, box), t, 'un tercero con la clave de A no la reproduce')
  assert.notEqual(dmcrypto.tag(c.sk, b.id, box), t, 'ni con la de B')
  assert.notEqual(dmcrypto.tag(a.sk, c.id, box), t, 'ni con otro destinatario')
  const box2 = dmcrypto.seal(a.sk, b.id, 'hola', { pad: true })
  assert.notEqual(dmcrypto.tag(a.sk, b.id, box2), t, 'el mismo texto a la misma persona da otra etiqueta: no se ve que es la misma pareja')
  assert.equal(dmcrypto.tag(a.sk, 'no es una clave', box), '', 'con una clave que no vale no lanza')
})

test('el evento: o lleva `to` (versiones anteriores) o `tag`, nunca los dos ni ninguno, y la firma cubre lo que lleve', () => {
  const a = keys()
  const b = keys()
  const box = dmcrypto.seal(a.sk, b.id, 'hola', { pad: true })
  const base = { a: a.id, n: 1, ts: Date.now(), t: 'dm', box }
  const firmado = (extra) => { const ev = { ...base, ...extra }; ev.sig = sign(a.sk, cleanEvent({ ...ev, sig: '0'.repeat(128) })); return ev }
  const conTag = firmado({ tag: dmcrypto.tag(a.sk, b.id, box) })
  const conTo = firmado({ to: b.id })
  const st = new Store(tmp()); st.open()
  assert.equal(st.add(conTag), 'new')
  assert.equal(st.add({ ...conTo, n: 2, sig: sign(a.sk, cleanEvent({ ...base, n: 2, to: b.id, sig: '0'.repeat(128) })) }), 'new', 'los directos de antes se siguen aceptando')
  assert.equal(st.add({ ...conTag, n: 3, to: b.id }), 'bad', 'con los dos, no')
  const sin = { ...base, n: 4 }; sin.sig = '0'.repeat(128)
  assert.equal(st.add(sin), 'bad', 'sin ninguno, no')
  assert.equal(st.add({ ...conTag, n: 5, tag: 'xyz' }), 'bad', 'una etiqueta que no es hex de 32')
  assert.equal(st.add({ ...conTag, n: 6, tag: 'a'.repeat(31) }), 'bad')
  // la firma cubre la etiqueta: cambiarla invalida el evento
  assert.equal(verify(cleanEvent(conTag)), true)
  assert.equal(verify(cleanEvent({ ...conTag, tag: dmcrypto.tag(a.sk, b.id, dmcrypto.seal(a.sk, b.id, 'otro', { pad: true })) })), false)
  // y una firma de `to` no vale como `tag` ni al revés (no se puede reinterpretar un evento)
  assert.equal(verify(cleanEvent({ ...conTo, to: undefined, tag: b.id.slice(0, 32) })), false)
})

test('en la sala: el tercero replica el directo pero no ve a quién va ni cuánto escribiste; los dos extremos lo leen', async () => {
  const K = newKey()
  const a = await spawn(K)
  const b = await spawn(K)
  const c = await spawn(K)
  await waitFor(() => [a, b, c].every((n) => n.peers.size === 2), 25000, 'malla de 3')
  const corto = a.dm(b.id, 'sí')
  const largo = a.dm(b.id, 'esto es bastante más largo que lo anterior, ' + 'y sigue '.repeat(10))
  assert.equal(corto.to, undefined, 'el destinatario no viaja en claro')
  assert.match(corto.tag, /^[0-9a-f]{32}$/)
  assert.equal(corto.box.length, largo.box.length, 'la longitud tampoco se ve: dos textos de distinta longitud pesan igual')
  await waitFor(() => c.store.events.has(idOf(largo)), 8000, 'C replica el directo')
  const visto = JSON.stringify(c.store.events.get(idOf(largo)))
  assert.ok(!visto.includes(b.id), 'C no ve el id del destinatario en lo que replica')
  assert.equal(c.openDm(c.store.events.get(idOf(largo))), null, 'C no lo abre')
  assert.deepEqual(c.dmHistory(a.id), [])
  assert.deepEqual(c.dmHistory(b.id), [])
  assert.deepEqual([...c.store.dmPeers(c.id).keys()], [], 'C no tiene conversaciones')
  await waitFor(() => b.dmHistory(a.id).length === 2, 8000, 'B recibe los dos')
  assert.deepEqual(b.dmHistory(a.id).map((m) => m.text), ['sí', 'esto es bastante más largo que lo anterior, ' + 'y sigue '.repeat(10)])
  assert.deepEqual(a.dmHistory(b.id).map((m) => m.text), b.dmHistory(a.id).map((m) => m.text), 'el emisor lee lo mismo')
  assert.deepEqual([...a.store.dmPeers(a.id).keys()], [b.id])
  assert.deepEqual([...b.store.dmPeers(b.id).keys()], [a.id])
  // respuesta, orden y borrado: solo el autor borra y desaparece de los dos
  b.dm(a.id, 'respuesta')
  await waitFor(() => a.dmHistory(b.id).length === 3, 8000, 'A recibe la respuesta')
  assert.equal(b.remove(idOf(corto)), null, 'el destinatario no borra lo del emisor')
  a.remove(idOf(corto))
  await waitFor(() => b.dmHistory(a.id).length === 2 && a.dmHistory(b.id).length === 2, 8000, 'el borrado llega a los dos')
  // tres conversaciones a la vez, cada una en su sitio
  c.dm(a.id, 'de C a A')
  await waitFor(() => a.dmHistory(c.id).length === 1, 8000, 'A recibe de C')
  assert.deepEqual([...a.store.dmPeers(a.id).keys()].sort(), [b.id, c.id].sort())
  assert.equal(b.dmHistory(c.id).length, 0, 'B no ve la conversación de A y C')
  assert.throws(() => a.dm(b.id, '€'.repeat(4000)), /demasiado largo/)
})

test('un equipo nuevo con la misma identidad recupera sus directos enviados y recibidos (el emisor averigua a quién se los escribió)', async () => {
  const K = newKey()
  const dirA = tmp()
  const a = await spawn(K, dirA)
  const b = await spawn(K)
  await waitFor(() => a.peers.has(b.id) && b.peers.has(a.id), 20000, 'conectados')
  a.dm(b.id, 'uno de A a B')
  b.dm(a.id, 'dos de B a A')
  a.dm(b.id, 'tres de A a B')
  await waitFor(() => b.dmHistory(a.id).length === 3 && a.dmHistory(b.id).length === 3, 8000, 'los tres en los dos lados')
  const esperado = a.dmHistory(b.id).map((m) => m.text)
  // reabrir el historial de A desde el disco: los suyos (con etiqueta) vuelven a ubicarse con quien corresponde
  await a.stop()
  const a2 = await spawn(K, dirA)
  assert.deepEqual(a2.dmHistory(b.id).map((m) => m.text), esperado, 'al reabrir, A recupera sus directos con B (los suyos y los de B)')
  assert.deepEqual([...a2.store.dmPeers(a2.id).keys()], [b.id])
})

test('un directo de antes (con `to`) se sigue leyendo y se mezcla con los nuevos', async () => {
  const K = newKey()
  const dirA = tmp()
  const a = await spawn(K, dirA)
  const b = await spawn(K)
  await waitFor(() => a.peers.has(b.id) && b.peers.has(a.id), 20000, 'conectados')
  // un evento como lo firmaba la versión anterior
  const sk = a.identity.keyPair.secretKey
  const viejo = { a: a.id, n: a.store.nextN(a.id), ts: Date.now() + 1, t: 'dm', to: b.id, box: dmcrypto.seal(sk, b.id, 'de la versión anterior') }
  viejo.sig = sign(sk, cleanEvent({ ...viejo, sig: '0'.repeat(128) }))
  assert.equal(a.store.add(viejo), 'new')
  a._broadcast({ t: 'ev', e: a.store.events.get(idOf(viejo)) })
  await waitFor(() => b.dmHistory(a.id).length === 1, 8000, 'B lo lee')
  a.dm(b.id, 'nuevo')
  await waitFor(() => b.dmHistory(a.id).length === 2, 8000, 'y el nuevo se junta con él')
  assert.deepEqual(b.dmHistory(a.id).map((m) => m.text), ['de la versión anterior', 'nuevo'])
  assert.deepEqual(a.dmHistory(b.id).map((m) => m.text), ['de la versión anterior', 'nuevo'])
})

test('un directo mío que llega antes de conocer a quien lo recibió se ubica en cuanto esa persona aparece (equipo nuevo que se pone al día)', async () => {
  const a = await spawn(newKey())
  const x = keys()
  const sk = a.identity.keyPair.secretKey
  const box = dmcrypto.seal(sk, x.id, 'escrito antes de que esta persona sea conocida', { pad: true })
  const ev = { a: a.id, n: a.store.nextN(a.id), ts: Date.now() + 5, t: 'dm', tag: dmcrypto.tag(sk, x.id, box), box }
  ev.sig = sign(sk, cleanEvent({ ...ev, sig: '0'.repeat(128) }))
  assert.equal(a.store.add(ev), 'new')
  assert.deepEqual(a.dmHistory(x.id), [], 'sin saber quién es X, aún no se puede ubicar')
  assert.ok(a._dmLoose.has(idOf(ev)))
  // llega el perfil de X (lo primero que publica un miembro): ahora sí se sabe a quién iba
  const prof = { a: x.id, n: 1, ts: Date.now(), t: 'prof', name: 'Xavi' }
  prof.sig = sign(x.sk, cleanEvent({ ...prof, sig: '0'.repeat(128) }))
  a._ingest(null, [prof])
  assert.deepEqual(a.dmHistory(x.id).map((m) => m.text), ['escrito antes de que esta persona sea conocida'])
  assert.ok(!a._dmLoose.has(idOf(ev)))
  assert.deepEqual([...a.store.dmPeers(a.id).keys()], [x.id])
})
