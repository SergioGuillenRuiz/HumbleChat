'use strict'
// Cifrado en reposo: líneas, archivos, adjuntos por bloques, migración de lo que estaba en claro y que nada se pise sin la clave.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { Vault } = require('../src/core/vault')
const { Blobs } = require('../src/core/blobs')
const { Store } = require('../src/core/store')
const { loadIdentity } = require('../src/core/identity')
const { ChatNode } = require('../src/core/node')
const { RoomStore } = require('../src/main/rooms')
const { loadVaultKey, VaultLocked } = require('../src/main/vaultkey')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-vault-'))
const KEY = crypto.randomBytes(32)
const V = () => new Vault(KEY)
const CHUNK = Vault.CHUNK

test('líneas: se cifran, no se repiten, no valen en otro contexto ni con otra clave, y lo que estaba en claro se lee', () => {
  const v = V()
  const a = v.sealLine('hola mundo')
  assert.ok(a.startsWith('~'))
  assert.ok(!a.includes('hola'))
  assert.notEqual(a, v.sealLine('hola mundo'), 'nonce aleatorio: dos cifrados del mismo texto no coinciden')
  assert.deepEqual(v.openLine(a), { text: 'hola mundo', plain: false })
  assert.equal(v.openLine(a, 'otro'), null, 'el contexto va autenticado')
  assert.equal(new Vault(crypto.randomBytes(32)).openLine(a), null, 'otra clave')
  assert.equal(new Vault(null).openLine(a), null, 'sin clave no se abre')
  assert.deepEqual(v.openLine('{"t":"msg"}'), { text: '{"t":"msg"}', plain: true }, 'una línea en claro (de antes) se lee')
  const roto = a.slice(0, -4) + 'AAAA'
  assert.equal(v.openLine(roto), null, 'manipulada: no se abre')
  assert.equal(new Vault(null).sealLine('x'), 'x', 'sin clave no cifra')
})

test('archivos: se guardan cifrados, atómicamente, y un archivo en claro se migra al leerlo; si no se puede abrir, lanza en vez de pisarlo', () => {
  const d = tmp()
  const f = path.join(d, 'x.json')
  fs.writeFileSync(f, JSON.stringify({ secreto: 'valor muy privado' }))
  const v = V()
  assert.deepEqual(v.readJson(f, 'x'), { secreto: 'valor muy privado' })
  const raw = fs.readFileSync(f)
  assert.ok(v.isSealedFile(raw), 'tras leerlo queda cifrado')
  assert.ok(!raw.toString('latin1').includes('privado'))
  assert.deepEqual(v.readJson(f, 'x'), { secreto: 'valor muy privado' })
  assert.throws(() => new Vault(crypto.randomBytes(32)).readJson(f, 'x'), /No se puede descifrar/)
  assert.throws(() => new Vault(null).readJson(f, 'x'), /No se puede descifrar/)
  assert.throws(() => v.readJson(f, 'otro'), /No se puede descifrar/, 'otro contexto')
  assert.equal(v.readJson(path.join(d, 'no-existe.json'), 'x'), null)
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o077, 0)
})

test('adjuntos: por bloques, con tamaño exacto, lectura completa, desde cualquier posición y verificando el hash', async () => {
  const d = tmp()
  const b = new Blobs(d, V())
  for (const n of [1, 100, CHUNK - 1, CHUNK, CHUNK + 1, CHUNK * 3, CHUNK * 3 + 17]) {
    const data = crypto.randomBytes(n)
    const { h, size } = b.put(data)
    assert.equal(size, n)
    const file = fs.readFileSync(b.path(h))
    assert.equal(file.length, Vault.blobFileSize(n))
    assert.equal(b.size(h), n, `tamaño del contenido (${n})`)
    assert.ok(n < 64 || !file.includes(data.subarray(0, 32)), 'el contenido no está en claro en disco')
    assert.ok(b.read(h).equals(data), `lectura completa (${n})`)
    const trozos = []
    for await (const c of b.stream(h)) trozos.push(c)
    assert.ok(Buffer.concat(trozos).equals(data), `stream (${n})`)
    const desde = Math.floor(n / 2)
    const resto = []
    for await (const c of b.stream(h, desde)) resto.push(c)
    assert.ok(Buffer.concat(resto).equals(data.subarray(desde)), `stream desde el byte ${desde} (${n})`)
  }
  // un adjunto truncado o manipulado no se acepta
  const { h } = b.put(crypto.randomBytes(CHUNK * 2 + 5))
  const f = b.path(h)
  const buf = fs.readFileSync(f)
  fs.writeFileSync(f, buf.subarray(0, buf.length - (CHUNK + 16))) // le quita el último bloque entero
  assert.throws(() => b.read(h), /dañado/)
  buf[100] ^= 1
  fs.writeFileSync(f, buf)
  assert.throws(() => b.read(h), /dañado/)
})

test('adjuntos recibidos de un amigo: se cifran según llegan y no queda ninguna copia en claro, ni siquiera la temporal', () => {
  const d = tmp()
  const b = new Blobs(d, V())
  const data = crypto.randomBytes(CHUNK * 2 + 1234)
  const h = crypto.createHash('sha256').update(data).digest('hex')
  assert.ok(b.begin(h, data.length, 'amigo'))
  let off = 0
  while (off < data.length) {
    const n = Math.min(7001, data.length - off) // trozos de tamaño distinto al de los bloques
    const r = b.write(h, off, data.subarray(off, off + n))
    off += n
    if (off < data.length) {
      assert.equal(r, 'more')
      const part = fs.readFileSync(b.path(h) + '.part')
      assert.ok(!part.includes(data.subarray(0, 24)), 'la descarga a medias tampoco está en claro')
    } else assert.equal(r, 'done')
  }
  assert.ok(b.read(h).equals(data))
  assert.equal(b.size(h), data.length)
  // con un hash que no corresponde, se descarta
  const falso = crypto.randomBytes(40)
  const hf = crypto.createHash('sha256').update('otra cosa').digest('hex')
  b.begin(hf, falso.length, 'amigo')
  assert.equal(b.write(hf, 0, falso), 'bad')
  assert.ok(!b.has(hf))
})

test('adjuntos de antes del cifrado: se leen en claro y la migración los cifra sin tocar lo que no es lo que dice ser', async () => {
  const d = tmp()
  const plano = new Blobs(d, null)
  const data = crypto.randomBytes(CHUNK + 500)
  const { h } = plano.put(data)
  fs.writeFileSync(path.join(d, 'a'.repeat(64)), 'esto no tiene ese hash')
  const b = new Blobs(d, V())
  assert.ok(b.read(h).equals(data), 'se lee en claro mientras tanto')
  assert.equal(b.size(h), data.length)
  assert.equal(await b.migrate(), 1)
  assert.ok(b.read(h).equals(data))
  assert.ok(!fs.readFileSync(b.path(h)).includes(data.subarray(0, 32)))
  assert.equal(fs.readFileSync(path.join(d, 'a'.repeat(64)), 'utf8'), 'esto no tiene ese hash', 'lo que no coincide con su hash no se toca')
  assert.equal(await b.migrate(), 0)
})

test('historial: se guarda cifrado línea a línea, se lee igual, y el de antes del cifrado se reescribe cifrado', async () => {
  const d = tmp()
  const id = loadIdentity(d, V())
  const { sign } = require('../src/core/sign')
  const mk = (n, text) => {
    const ev = { a: id.id, n, ts: 1000 + n, t: 'msg', ch: 'general', text, sig: '0'.repeat(128) }
    const { cleanEvent } = require('../src/core/store')
    ev.sig = sign(id.keyPair.secretKey, cleanEvent(ev))
    return ev
  }
  // 1) historial en claro (versión anterior)
  const s0 = new Store(d, null)
  s0.open()
  s0.add(mk(1, 'mensaje antiguo en claro'))
  await s0.close()
  assert.ok(fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').includes('mensaje antiguo'))
  // 2) con clave: se migra
  const s1 = new Store(d, V())
  s1.open()
  assert.equal(s1.events.size, 1)
  assert.ok(!fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').includes('mensaje antiguo'), 'tras abrirlo ya no está en claro')
  s1.add(mk(2, 'mensaje nuevo'))
  await s1.close()
  const raw = fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8')
  assert.ok(raw.split('\n').filter(Boolean).every((l) => l.startsWith('~')), 'todas las líneas cifradas')
  assert.ok(!raw.includes('mensaje'))
  // 3) otra sesión lo lee entero
  const s2 = new Store(d, V())
  s2.open()
  assert.deepEqual([...s2.events.values()].map((e) => e.text).sort(), ['mensaje antiguo en claro', 'mensaje nuevo'])
  // 4) con otra clave (o sin ella) no se abre ni se pisa
  assert.throws(() => new Store(d, new Vault(crypto.randomBytes(32))).open(), /No se puede descifrar/)
  assert.throws(() => new Store(d, null).open(), /No se puede descifrar/)
  assert.equal(fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8'), raw, 'el historial cifrado sigue intacto')
})

test('identidad: la clave secreta no está en claro; se migra la de antes; sin la clave no se crea otra encima', () => {
  const d = tmp()
  const antes = loadIdentity(d, null) // versión anterior: en claro
  assert.ok(fs.readFileSync(path.join(d, 'identity.json'), 'utf8').includes('seed'))
  const ahora = loadIdentity(d, V())
  assert.equal(ahora.id, antes.id, 'misma identidad')
  assert.ok(!fs.readFileSync(path.join(d, 'identity.json')).toString('latin1').includes('seed'))
  ahora.setName('Ana')
  assert.equal(loadIdentity(d, V()).name, 'Ana')
  assert.equal(loadIdentity(d, V()).id, antes.id)
  assert.throws(() => loadIdentity(d, new Vault(crypto.randomBytes(32))), /No se puede descifrar/, 'con otra clave no se genera una identidad nueva')
  assert.throws(() => loadIdentity(d, null), /No se puede descifrar/)
})

test('rooms.json (lleva las llaves de las salas): cifrado, migrado y sin pisarse', () => {
  const d = tmp()
  const k = crypto.randomBytes(32).toString('hex')
  new RoomStore(d).add(k) // en claro
  assert.ok(fs.readFileSync(path.join(d, 'rooms.json'), 'utf8').includes(k))
  const s = new RoomStore(d, { vault: V() })
  assert.equal(s.list().length, 1)
  assert.ok(!fs.readFileSync(path.join(d, 'rooms.json')).toString('latin1').includes(k), 'tras abrirlo, cifrado')
  s.add(crypto.randomBytes(32).toString('hex'))
  assert.equal(new RoomStore(d, { vault: V() }).list().length, 2)
  assert.throws(() => new RoomStore(d, { vault: new Vault(crypto.randomBytes(32)) }), /No se pueden descifrar/)
})

test('clave del cifrado: se crea sola, se reutiliza, pasa al llavero cuando aparece y nunca se inventa otra si el llavero no abre', () => {
  const d = tmp()
  const fake = (ok) => ({
    isEncryptionAvailable: () => ok,
    getSelectedStorageBackend: () => (ok ? 'gnome_libsecret' : 'basic_text'),
    encryptString: (s) => Buffer.from('E:' + s),
    decryptString: (b) => { const t = b.toString(); if (!t.startsWith('E:')) throw new Error('no se puede abrir'); return t.slice(2) }
  })
  const sinLlavero = loadVaultKey({ dir: d, safeStorage: fake(false), env: {} })
  assert.deepEqual([sinLlavero.mode, sinLlavero.key.length], ['file', 32])
  assert.ok(loadVaultKey({ dir: d, safeStorage: fake(false), env: {} }).key.equals(sinLlavero.key), 'se reutiliza')
  const conLlavero = loadVaultKey({ dir: d, safeStorage: fake(true), env: {} })
  assert.equal(conLlavero.mode, 'os', 'al aparecer un llavero, la clave pasa a guardarse ahí')
  assert.ok(conLlavero.key.equals(sinLlavero.key), 'y es la misma: no se pierde nada')
  assert.ok(!fs.readFileSync(path.join(d, 'vault.bin'), 'utf8').includes(conLlavero.key.toString('base64')))
  assert.ok(loadVaultKey({ dir: d, safeStorage: fake(true), env: {} }).key.equals(sinLlavero.key))
  const roto = { ...fake(true), decryptString: () => { throw new Error('llavero reiniciado') } }
  assert.throws(() => loadVaultKey({ dir: d, safeStorage: roto, env: {} }), VaultLocked, 'si ya había clave y no se abre, no se crea otra')
  assert.equal(loadVaultKey({ dir: tmp(), safeStorage: fake(true), env: { HUMBLECHAT_VAULT_KEY: 'ab'.repeat(32) } }).mode, 'env')
})

test('nodos reales con cifrado: el historial, los adjuntos y la identidad quedan ilegibles en disco y se leen al volver a abrir', async () => {
  const testnet = await createTestnet(3)
  const d = tmp()
  const secreto = 'mensaje-muy-secreto-' + crypto.randomBytes(4).toString('hex')
  const foto = crypto.randomBytes(CHUNK * 2 + 9)
  try {
    const mk = () => new ChatNode({ dir: d, groupKey: crypto.createHash('sha256').update('k').digest('hex'), dht: testnet.createNode(), vault: V() })
    let n = mk()
    await n.start()
    n.send('general', secreto, [n.addBlob(foto, { name: 'foto.png', mime: 'image/png' })])
    await n.stop()
    const todos = []
    const rec = (p) => { for (const f of fs.readdirSync(p, { withFileTypes: true })) f.isDirectory() ? rec(path.join(p, f.name)) : todos.push(path.join(p, f.name)) }
    rec(d)
    for (const f of todos) {
      const bytes = fs.readFileSync(f)
      assert.ok(!bytes.includes(Buffer.from(secreto)), `${path.relative(d, f)} no tiene el mensaje en claro`)
      assert.ok(!bytes.includes(foto.subarray(0, 32)), `${path.relative(d, f)} no tiene la foto en claro`)
      assert.ok(!bytes.includes(Buffer.from('seed')), `${path.relative(d, f)} no tiene la clave de identidad en claro`)
    }
    n = mk()
    await n.start()
    const ev = n.history('general', { limit: 10 }).find((e) => e.text === secreto)
    assert.ok(ev, 'al volver a abrir se lee el historial')
    assert.ok(n.blobs.read(ev.att[0].h).equals(foto), 'y el adjunto')
    await n.stop()
    const otra = new ChatNode({ dir: d, groupKey: crypto.createHash('sha256').update('k').digest('hex'), dht: testnet.createNode(), vault: new Vault(crypto.randomBytes(32)) })
    await assert.rejects(() => otra.start(), /No se puede descifrar/, 'con otra clave no arranca ni pisa nada')
  } finally { await testnet.destroy() }
})
