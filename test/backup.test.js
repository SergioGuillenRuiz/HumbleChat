'use strict'
// Copia de seguridad de la cuenta: frase, cifrado (el mismo vault.js), ida y vuelta en un equipo con OTRA clave de disco,
// frase equivocada, archivo ajeno, no pisar otra cuenta y recordatorios.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { Vault } = require('../src/core/vault')
const { loadIdentity } = require('../src/core/identity')
const { generateKey } = require('../src/core/groupkey')
const { RoomStore } = require('../src/main/rooms')
const B = require('../src/core/backup')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bk-'))
const newKey = () => crypto.randomBytes(32)
const AV = Buffer.from('avatar-de-prueba-webp'.repeat(20))
const PHRASE = 'ABCD-EFGH-JKLM-NPQR-STUV'

/** Un equipo con su propia clave de disco, una identidad, un avatar y dos salas (una con la llave renovada). */
function machine() {
  const dir = tmp()
  const vault = new Vault(newKey())
  const id = loadIdentity(path.join(dir, 'data'), vault)
  id.setName('Ana Prueba')
  vault.writeFile(path.join(dir, 'data', 'avatar.bin'), AV, 'avatar')
  const store = new RoomStore(dir, { vault })
  const r1 = store.add(generateKey(), { name: 'Los de siempre', founder: true })
  const r2 = store.add(generateKey(), { name: 'Trabajo' })
  store.setKey(r2.id, { key: generateKey(), epoch: 2, oldKeys: [{ key: r2.key, until: Date.now() + 5 * 24 * 3600 * 1000 }] })
  return { dir, vault, id, store, r1, r2, identityDir: path.join(dir, 'data') }
}

test('la frase generada tiene 100 bits, es distinta cada vez y se perdona al escribirla', () => {
  const a = B.makePhrase(); const b = B.makePhrase()
  assert.match(a, /^([A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/)
  assert.notEqual(a, b)
  const compact = a.replace(/-/g, '')
  assert.equal(B.canonPhrase(a), compact)
  assert.equal(B.canonPhrase(a.toLowerCase()), compact, 'mayúsculas da igual')
  assert.equal(B.canonPhrase(a.replace(/-/g, ' ')), compact, 'espacios en vez de guiones')
  assert.equal(B.canonPhrase('  mi frase propia larga  '), 'mi frase propia larga', 'una propia se respeta (solo se recortan los extremos)')
  assert.notEqual(B.canonPhrase('Mi Frase Propia'), B.canonPhrase('mi frase propia'))
})

test('una frase propia necesita al menos 10 caracteres y no puede estar vacía', () => {
  assert.throws(() => B.checkPhrase(''), (e) => e.code === 'vacia')
  assert.throws(() => B.checkPhrase('corta'), (e) => e.code === 'corta')
  assert.doesNotThrow(() => B.checkPhrase('una frase de verdad'))
  assert.doesNotThrow(() => B.checkPhrase(B.makePhrase()))
})

test('ida y vuelta: otro equipo con otra clave de disco queda con la misma identidad, avatar y salas', () => {
  const a = machine()
  const file = B.createBackup({ identityDir: a.identityDir, rooms: a.store.list(), vault: a.vault, phrase: PHRASE })
  assert.ok(file.subarray(0, 4).equals(Buffer.from('HCK1')))
  // El archivo es ruido: ni la semilla, ni las llaves, ni el nombre aparecen
  const seed = a.vault.readJson(path.join(a.identityDir, 'identity.json'), 'identity').seed
  const hay = file.toString('latin1') + file.toString('hex') + file.toString('base64')
  for (const secret of [seed, a.r1.key, a.r2.key, 'Ana Prueba', 'Trabajo']) assert.ok(!hay.includes(secret), 'no debe verse ' + secret.slice(0, 8))

  // Otro equipo (otra clave de disco)
  const dir = tmp()
  const vault = new Vault(newKey())
  const store = new RoomStore(dir, { vault })
  const data = B.readBackup(file, 'abcd efgh jklm npqr stuv') // tolerante: minúsculas y espacios
  const done = B.applyBackup(data, { identityDir: path.join(dir, 'data'), store, vault })
  assert.deepEqual(done, { rooms: 2, name: 'Ana Prueba', replaced: false })

  const id = loadIdentity(path.join(dir, 'data'), vault)
  assert.equal(id.id, a.id.id, 'misma identidad: los demás te ven como la misma persona')
  assert.equal(id.name, 'Ana Prueba')
  assert.deepEqual(vault.openFile(fs.readFileSync(path.join(dir, 'data', 'avatar.bin')), 'avatar'), AV)
  // en el disco nuevo todo queda cifrado con SU clave, no en claro
  for (const f of ['data/identity.json', 'data/avatar.bin', 'rooms.json']) assert.ok(vault.isSealedFile(fs.readFileSync(path.join(dir, f))), f + ' cifrado')

  const rooms = new RoomStore(dir, { vault }).list() // recargado desde el disco
  assert.deepEqual(rooms.map((r) => r.name).sort(), ['Los de siempre', 'Trabajo'])
  const trabajo = rooms.find((r) => r.name === 'Trabajo')
  assert.equal(trabajo.key, a.store.get(a.r2.id).key, 'la llave actual')
  assert.equal(trabajo.epoch, 2)
  assert.equal(trabajo.oldKeys.length, 1, 'y la anterior que aún se escucha, para recibir la renovación')
  assert.ok(rooms.every((r) => r.founder !== true), 'quien restaura no vuelve a constituir las votaciones de una sala que ya las tiene')
})

test('frase equivocada, archivo ajeno o dañado: error claro y no se toca nada', () => {
  const a = machine()
  const file = B.createBackup({ identityDir: a.identityDir, rooms: a.store.list(), vault: a.vault, phrase: PHRASE })
  assert.throws(() => B.readBackup(file, 'ABCD-EFGH-JKLM-NPQR-STUW'), (e) => e.name === 'BackupError' && e.code === 'frase')
  assert.throws(() => B.readBackup(file, 'otra cosa distinta'), (e) => e.code === 'frase')
  assert.throws(() => B.readBackup(Buffer.from('esto no es una copia de seguridad en absoluto'), PHRASE), (e) => e.code === 'formato')
  assert.throws(() => B.readBackup(Buffer.alloc(0), PHRASE), (e) => e.code === 'formato')
  const flipped = Buffer.from(file); flipped[flipped.length - 5] ^= 1
  assert.throws(() => B.readBackup(flipped, PHRASE), (e) => e.code === 'frase', 'un bit cambiado no se acepta (autenticado)')
  assert.throws(() => B.readBackup(file.subarray(0, file.length - 10), PHRASE), (e) => e.code === 'frase', 'truncada tampoco')
  const badN = Buffer.from(file); badN[4] = 40
  assert.throws(() => B.readBackup(badN, PHRASE), (e) => e.code === 'formato', 'un coste absurdo no se intenta')
})

test('restaurar sobre otra cuenta la conserva aparte y no deja el avatar ajeno', () => {
  const a = machine()
  const file = B.createBackup({ identityDir: a.identityDir, rooms: a.store.list(), vault: a.vault, phrase: PHRASE })
  const b = machine() // otra persona que ya había empezado de cero en este equipo
  const before = b.vault.readJson(path.join(b.identityDir, 'identity.json'), 'identity').seed
  const done = B.applyBackup(B.readBackup(file, PHRASE), { identityDir: b.identityDir, store: b.store, vault: b.vault })
  assert.equal(done.replaced, true)
  assert.equal(loadIdentity(b.identityDir, b.vault).id, a.id.id)
  const kept = b.vault.readJson(path.join(b.identityDir, 'identity.antes.json'), 'identity')
  assert.equal(kept.seed, before, 'la cuenta anterior sigue ahí, cifrada')
})

test('una copia sin avatar ni salas también se restaura', () => {
  const dir = tmp(); const vault = new Vault(newKey())
  loadIdentity(path.join(dir, 'data'), vault)
  const file = B.createBackup({ identityDir: path.join(dir, 'data'), rooms: [], vault, phrase: 'una frase de verdad' })
  const data = B.readBackup(file, 'una frase de verdad')
  assert.equal(data.avatar, null)
  assert.deepEqual(data.rooms, [])
})

test('sin identidad guardada no hay nada que copiar', () => {
  const dir = tmp()
  assert.throws(() => B.createBackup({ identityDir: path.join(dir, 'data'), rooms: [], vault: new Vault(newKey()), phrase: PHRASE }), (e) => e.code === 'formato')
})

test('recordatorios: una vez a los 3 días sin copia y a los 30 con copia vieja, sin insistir', () => {
  const D = 24 * 3600 * 1000
  const now = 100 * D
  assert.equal(B.reminderDue({ now, firstRunAt: 0 }), false, 'sin saber desde cuándo se usa, no se avisa')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 1 * D }), false, 'primer día: nada')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 4 * D }), true, 'a los 3 días sin copia')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 4 * D, nagAt: now - 2 * D }), false, 'ya se avisó hace poco')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 40 * D, nagAt: now - 8 * D }), true, 'y pasada una semana, otra vez')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 60 * D, backupAt: now - 10 * D }), false, 'copia reciente')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 60 * D, backupAt: now - 31 * D }), true, 'copia de hace más de un mes')
  assert.equal(B.reminderDue({ now, firstRunAt: now - 60 * D, backupAt: now - 31 * D, nagAt: now - 5 * D }), false)
})

test('las marcas «verificado» viajan en la copia; las inválidas y las copias antiguas no rompen nada', () => {
  const a = machine()
  const amigo = crypto.randomBytes(32).toString('hex')
  const verified = { [amigo]: 1700000000000, 'no-es-una-identidad': 5, [crypto.randomBytes(32).toString('hex')]: 'ayer' }
  const file = B.createBackup({ identityDir: a.identityDir, rooms: a.store.list(), vault: a.vault, phrase: PHRASE, verified })
  assert.deepEqual(B.readBackup(file, PHRASE).verified, { [amigo]: 1700000000000 }, 'solo identidades válidas con fecha numérica')
  const sin = B.createBackup({ identityDir: a.identityDir, rooms: a.store.list(), vault: a.vault, phrase: PHRASE })
  assert.deepEqual(B.readBackup(sin, PHRASE).verified, {}, 'una copia sin marcas devuelve vacío')
  const hay = file.toString('latin1') + file.toString('hex')
  assert.ok(!hay.includes(amigo), 'a quién has verificado tampoco se ve sin la frase')
})
