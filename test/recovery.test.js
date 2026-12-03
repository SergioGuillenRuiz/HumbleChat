'use strict'
// Recuperar la cuenta con amigos (core/recovery.js): formato estricto, códigos, reparto y apertura con partes que mienten.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { Vault } = require('../src/core/vault')
const backup = require('../src/core/backup')
const R = require('../src/core/recovery')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-rec-'))
const vault = new Vault(crypto.randomBytes(32))

/** Una cuenta de verdad en disco, una copia cifrada con K y el reparto. */
function cuenta({ name = 'Ana', rooms = 2, t = 2, n = 3, K = crypto.randomBytes(32) } = {}) {
  const dir = tmp()
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name }, 'identity')
  const list = Array.from({ length: rooms }, (_, i) => ({ key: crypto.randomBytes(32).toString('hex'), name: 'Sala ' + i, epoch: i }))
  const blob = backup.createBackup({ identityDir: dir, rooms: list, vault, phrase: R.phraseOf(K), withAvatar: false })
  const id = R.idOfSeed(seed)
  const set = R.makePackages({ owner: id, t, n, blob, K })
  return { dir, seed, id, K, blob, list, ...set }
}

test('un paquete válido se acepta (copiado y limpio) y todo lo que no encaja EXACTAMENTE se descarta', () => {
  const { packages } = cuenta()
  const p = packages[0]
  assert.deepEqual(R.cleanPackage(p), p)
  assert.notEqual(R.cleanPackage(p), p, 'se devuelve una copia')
  const bad = [
    null, undefined, 5, 'x', [], {}, { ...p, extra: 1 }, { ...p, v: 2 }, { ...p, set: 'zz' }, { ...p, set: p.set.toUpperCase() }, { ...p, i: 0 }, { ...p, i: 4 }, { ...p, i: 1.5 }, { ...p, t: 1 }, { ...p, t: 4 }, { ...p, n: 1 },
    { ...p, n: 8 }, { ...p, share: p.share.slice(2) }, { ...p, share: 'g'.repeat(64) }, { ...p, check: 'a' }, { ...p, owner: 'ab' }, { ...p, blob: '' }, { ...p, blob: 'no es base64!' }, { ...p, blob: 'A'.repeat(R.LIMITS.MAX_BLOB_B64 + 1) },
    { ...p, at: -1 }, { ...p, at: 1.5 }, { ...p, at: '5' }, Object.create(p)
  ]
  for (const b of bad) assert.equal(R.cleanPackage(b), null, JSON.stringify(b)?.slice(0, 90))
  const { share, ...sin } = p
  assert.equal(R.cleanPackage(sin), null, 'faltan claves')
  assert.equal(R.cleanPackage(JSON.parse('{"__proto__":{"x":1},"v":1}')), null)
})

test('los mensajes de custodia: solo put, upd, del y ack, con formato exacto', () => {
  const { packages, set } = cuenta()
  const blob = packages[0].blob
  assert.deepEqual(R.cleanMsg({ k: 'put', pkg: packages[1] }), { k: 'put', pkg: packages[1] })
  assert.deepEqual(R.cleanMsg({ k: 'upd', set, blob, at: 5 }), { k: 'upd', set, blob, at: 5 })
  assert.deepEqual(R.cleanMsg({ k: 'del', set }), { k: 'del', set })
  assert.deepEqual(R.cleanMsg({ k: 'ack', set, ok: true }), { k: 'ack', set, ok: true })
  assert.deepEqual(R.cleanMsg({ k: 'uack', set, at: 7 }), { k: 'uack', set, at: 7 })
  assert.deepEqual(R.cleanMsg({ k: 'dack', set }), { k: 'dack', set })
  for (const b of [null, 5, [], {}, { k: 'zzz' }, { k: 'put' }, { k: 'put', pkg: { ...packages[0], extra: 1 } }, { k: 'put', pkg: packages[0], x: 1 }, { k: 'upd', set, blob, at: -3 }, { k: 'upd', set: 'zz', blob, at: 1 },
    { k: 'del', set: 5 }, { k: 'del', set, x: 1 }, { k: 'ack', set, ok: 'si' }, { k: 'ack', set }, { k: 'ack', set, ok: 1 }, { k: 'uack', set }, { k: 'uack', set, at: -1 }, { k: 'dack' }, { k: 'dack', set, x: 1 }]) assert.equal(R.cleanMsg(b), null, JSON.stringify(b)?.slice(0, 80))
  const trap = { k: 'del' }; Object.defineProperty(trap, 'set', { enumerable: true, get() { throw new Error('x') } })
  assert.equal(R.cleanMsg(trap), null)
  assert.equal(R.cleanMsg({ k: 'upd', set, blob: 'A'.repeat(R.LIMITS.MAX_BLOB_B64 + 1), at: 1 }), null)
})

test('el código: ida y vuelta, tolera mayúsculas, espacios y guiones, y NINGÚN error de teclado pasa', () => {
  for (let i = 0; i < 200; i++) {
    const pub = crypto.randomBytes(32)
    const code = R.encodeCode(pub)
    assert.match(code, /^([A-Z2-9]{5}-){11}[A-Z2-9]{3}$/, 'doce grupos, el último de tres')
    assert.ok(R.decodeCode(code).equals(pub))
    assert.ok(R.decodeCode(code.toLowerCase()).equals(pub))
    assert.ok(R.decodeCode(' ' + code.replace(/-/g, ' ') + '\n').equals(pub))
    assert.ok(R.decodeCode(code.replace(/-/g, '')).equals(pub))
  }
  const pub = crypto.randomBytes(32)
  const code = R.encodeCode(pub).replace(/-/g, '')
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let wrong = 0
  for (let i = 0; i < code.length; i++) for (const c of alpha) {
    if (c === code[i]) continue
    const mut = code.slice(0, i) + c + code.slice(i + 1)
    let ok = false
    try { ok = R.decodeCode(mut).equals(pub) } catch { /* se detecta */ }
    assert.equal(ok, false, `posición ${i} cambiada por ${c}`)
    wrong++
  }
  assert.equal(wrong, 58 * 31)
  // letras intercambiadas, borradas o de más
  for (let i = 0; i < code.length - 1; i++) { if (code[i] === code[i + 1]) continue; assert.throws(() => R.decodeCode(code.slice(0, i) + code[i + 1] + code[i] + code.slice(i + 2)), R.RecoveryError) }
  assert.throws(() => R.decodeCode(code.slice(1)), /no está completo/)
  assert.throws(() => R.decodeCode(code + 'A'), /no está completo/)
  assert.throws(() => R.decodeCode(''), R.RecoveryError)
  assert.throws(() => R.decodeCode(null), R.RecoveryError)
  assert.throws(() => R.decodeCode(code.slice(0, 57) + '0'), /caracteres que no son/, 'el 0 no está en el alfabeto')
  assert.throws(() => R.decodeCode(code.slice(0, 57) + 'I'), /caracteres que no son/)
  assert.throws(() => R.decodeCode('é'.repeat(58)), R.RecoveryError)
  assert.throws(() => R.encodeCode(Buffer.alloc(31)), RangeError)
  assert.throws(() => R.encodeCode('x'), RangeError)
})

test('el código no es una forma de entrar: dos claves distintas dan códigos distintos y el último símbolo es canónico', () => {
  const seen = new Set()
  for (let i = 0; i < 500; i++) seen.add(R.encodeCode(crypto.randomBytes(32)))
  assert.equal(seen.size, 500)
  const code = R.encodeCode(Buffer.alloc(32, 7)).replace(/-/g, '')
  // los dos bits sobrantes del último símbolo deben ser cero: otra forma de escribir el mismo código se rechaza
  const last = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'.indexOf(code[57])
  for (let v = 0; v < 32; v++) {
    if (v === last) continue
    assert.throws(() => R.decodeCode(code.slice(0, 57) + 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[v]), R.RecoveryError, 'símbolo final ' + v)
  }
})

test('el reparto: límites de n y t, una parte por amigo, y la copia cifrada va en todas', () => {
  const a = cuenta({ t: 2, n: 3 })
  assert.equal(a.packages.length, 3)
  assert.deepEqual(a.packages.map((p) => p.i), [1, 2, 3])
  assert.ok(a.packages.every((p) => p.set === a.set && p.owner === a.id && p.t === 2 && p.n === 3 && p.blob === a.packages[0].blob && p.check === a.packages[0].check))
  assert.equal(new Set(a.packages.map((p) => p.share)).size, 3)
  assert.ok(a.packages.every((p) => p.share !== a.K.toString('hex')), 'ninguna parte es la clave')
  for (const [t, n] of [[1, 3], [1, 2], [2, 1], [1, 1], [2, 8], [2.5, 4], [4, 3], [0, 5], ['2', 4]]) assert.throws(() => R.makePackages({ owner: a.id, t, n, blob: a.blob, K: a.K }), R.RecoveryError, `t=${t} n=${n}`)
  assert.throws(() => R.makePackages({ owner: 'x', t: 2, n: 3, blob: a.blob, K: a.K }), R.RecoveryError)
  assert.throws(() => R.makePackages({ owner: a.id, t: 2, n: 3, blob: a.blob, K: Buffer.alloc(5) }), R.RecoveryError)
  assert.throws(() => R.makePackages({ owner: a.id, t: 2, n: 3, blob: Buffer.alloc(200_000, 1), K: a.K }), /demasiado grande/)
  for (const [t, n] of [[2, 2], [2, 3], [3, 3], [2, 4], [3, 5], [4, 7], [5, 7], [6, 7], [7, 7]]) assert.doesNotThrow(() => R.makePackages({ owner: a.id, t, n, blob: a.blob, K: a.K }), `t=${t} n=${n}`)
})

test('con k partes se abre la cuenta (todas las combinaciones), con menos no, y sale lo guardado', () => {
  const a = cuenta({ t: 3, n: 5, rooms: 3 })
  for (const sub of [[0, 1, 2], [0, 2, 4], [1, 3, 4], [2, 3, 4], [0, 1, 2, 3, 4]]) {
    const r = R.openPackages(sub.map((i) => a.packages[i]))
    assert.equal(r.ok, true, 'partes ' + sub)
    assert.equal(r.K, a.K.toString('hex'))
    assert.equal(r.owner, a.id)
    assert.equal(r.data.identity.seed, a.seed)
    assert.equal(r.data.identity.name, 'Ana')
    assert.deepEqual(r.data.rooms.map((x) => x.key), a.list.map((x) => x.key))
    assert.equal(r.data.avatar, null)
  }
  const poco = R.openPackages([a.packages[0], a.packages[3]])
  assert.equal(poco.ok, false)
  assert.deepEqual(poco.progress, [{ set: a.set, owner: a.id, have: 2, need: 3 }])
  assert.deepEqual(R.openPackages([]), { ok: false, progress: [] })
})

test('una parte falsa entre las buenas no impide recuperar (se prueban combinaciones), pero k falsas no abren nada', () => {
  const a = cuenta({ t: 2, n: 4 })
  const falsa = { ...a.packages[0], share: crypto.randomBytes(32).toString('hex') } // «soy el amigo 1» con una parte inventada
  const r = R.openPackages([falsa, a.packages[1], a.packages[2]])
  assert.equal(r.ok, true)
  assert.deepEqual(r.from.sort(), [2, 3])
  // el mismo número de parte repetido: la buena y la trampa
  assert.equal(R.openPackages([falsa, a.packages[0], a.packages[1]]).ok, true)
  // todas las que hay son falsas
  const f2 = { ...a.packages[1], share: crypto.randomBytes(32).toString('hex') }
  assert.equal(R.openPackages([falsa, f2]).ok, false)
  // una buena y una falsa: no basta
  assert.equal(R.openPackages([falsa, a.packages[1]]).ok, false)
})

test('una copia falsa (de otra cuenta, o inventada) no se abre ni aunque las partes sean buenas, y no tapa a la verdadera', () => {
  const a = cuenta({ t: 2, n: 3 })
  const otra = cuenta({ t: 2, n: 3, name: 'Intruso' })
  // el amigo 1 manda su parte buena con la copia de OTRA cuenta
  const mezcla = { ...a.packages[0], blob: otra.packages[0].blob }
  const r = R.openPackages([mezcla, a.packages[1], a.packages[2]])
  assert.equal(r.ok, true)
  assert.equal(r.data.identity.name, 'Ana', 'se usó la copia que sí abre la clave')
  // solo hay copias falsas
  const sola = R.openPackages([mezcla, { ...a.packages[1], blob: otra.packages[0].blob }])
  assert.equal(sola.ok, false)
  // copia basura con formato válido
  const basura = { ...a.packages[0], blob: Buffer.alloc(200, 3).toString('base64') }
  assert.equal(R.openPackages([basura, { ...a.packages[1], blob: basura.blob }]).ok, false)
})

test('si dentro de la copia hay otra identidad que la del dueño que dicen las partes, se rechaza', () => {
  const K = crypto.randomBytes(32)
  const a = cuenta({ K, t: 2, n: 3 })
  // un impostor que SÍ conoce K (k amigos confabulados) intenta colar una copia de otra identidad bajo el nombre del dueño
  const dir = tmp()
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Otro' }, 'identity')
  const blob = backup.createBackup({ identityDir: dir, rooms: [], vault, phrase: R.phraseOf(K), withAvatar: false })
  const mal = R.makePackages({ owner: a.id, t: 2, n: 3, blob, K }) // owner = Ana, pero la copia es de «Otro»
  assert.equal(R.openPackages([mal.packages[0], mal.packages[1]]).ok, false)
})

test('varios repartos mezclados (de dos cuentas): cada uno se abre por separado y no se confunden', () => {
  const a = cuenta({ t: 2, n: 3 })
  const b = cuenta({ t: 2, n: 3, name: 'Beto' })
  const mixed = [a.packages[0], b.packages[1], a.packages[2], b.packages[0]]
  const r = R.openPackages(mixed)
  assert.equal(r.ok, true)
  assert.ok([a.id, b.id].includes(r.owner))
  // una parte de cada cuenta no vale
  assert.equal(R.openPackages([a.packages[0], b.packages[1]]).ok, false)
})

test('de varias copias que abre la clave verdadera se usa la más nueva (una custodia que no se enteró de los cambios no manda)', () => {
  const K = crypto.randomBytes(32)
  const dir = tmp()
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Ana' }, 'identity')
  const phrase = R.phraseOf(K)
  const vieja = backup.createBackup({ identityDir: dir, rooms: [{ key: 'a'.repeat(64), name: 'Vieja', epoch: 0 }], vault, phrase, withAvatar: false })
  const nueva = backup.createBackup({ identityDir: dir, rooms: [{ key: 'b'.repeat(64), name: 'Nueva', epoch: 1 }], vault, phrase, withAvatar: false })
  const id = R.idOfSeed(seed)
  const set = R.makePackages({ owner: id, t: 2, n: 3, blob: vieja, K, now: 1000 })
  const conNueva = (p) => ({ ...p, blob: nueva.toString('base64'), at: 2000 })
  const r = R.openPackages([set.packages[0], conNueva(set.packages[1]), conNueva(set.packages[2])])
  assert.equal(r.ok, true)
  assert.equal(r.data.rooms[0].name, 'Nueva')
  assert.equal(R.openPackages([set.packages[0], set.packages[1]]).data.rooms[0].name, 'Vieja')
})

test('una copia VIEJA con una fecha declarada inflada no gana: manda la fecha de DENTRO de la copia (autenticada por el cifrado)', () => {
  const K = crypto.randomBytes(32)
  const dir = tmp()
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Ana' }, 'identity')
  const phrase = R.phraseOf(K)
  const vieja = backup.createBackup({ identityDir: dir, rooms: [{ key: 'a'.repeat(64), name: 'Vieja', epoch: 0 }], vault, phrase, withAvatar: false })
  const t0 = Date.now()
  while (Date.now() === t0) { /* la fecha de dentro es el reloj del equipo: se espera a que cambie el milisegundo */ }
  const nueva = backup.createBackup({ identityDir: dir, rooms: [{ key: 'b'.repeat(64), name: 'Nueva', epoch: 1 }], vault, phrase, withAvatar: false })
  const id = R.idOfSeed(seed)
  const set = R.makePackages({ owner: id, t: 2, n: 3, blob: nueva, K, now: 1000 })
  // un amigo malicioso sirve la copia VIEJA diciendo que es de dentro de mil años
  const mala = { ...set.packages[0], blob: vieja.toString('base64'), at: 2 ** 52 }
  const r = R.openPackages([mala, set.packages[1], set.packages[2]])
  assert.equal(r.ok, true)
  assert.equal(r.data.rooms[0].name, 'Nueva')
})

test('el tope de combinaciones acota el trabajo (y con el tope normal sigue encontrando la buena entre muchas variantes)', () => {
  const a = cuenta({ t: 4, n: 7 })
  const mix = []
  for (const p of a.packages) { for (let v = 0; v < 2; v++) mix.push({ ...p, share: crypto.randomBytes(32).toString('hex') }); mix.push(p) } // las falsas llegan ANTES que la buena
  assert.equal(R.openPackages(mix).ok, true, 'con tres versiones de cada parte, la buena aparece')
  assert.equal(R.openPackages(mix, { limits: { ...R.LIMITS, MAX_TRIES: 3 } }).ok, false, 'con un tope diminuto se rinde en vez de seguir probando')
})

test('un atacante que manda muchísimas variantes no hace trabajar sin límite al equipo nuevo', () => {
  const a = cuenta({ t: 4, n: 7 })
  const flood = []
  for (let i = 1; i <= 7; i++) for (let v = 0; v < 50; v++) flood.push({ ...a.packages[i - 1], share: crypto.randomBytes(32).toString('hex') })
  const t0 = Date.now()
  const r = R.openPackages(flood)
  assert.equal(r.ok, false)
  assert.ok(Date.now() - t0 < 8000, 'acotado (' + (Date.now() - t0) + ' ms)')
  // y el flujo legítimo sigue valiendo aunque haya sido inundado de falsas: con las 4 buenas entre variantes limitadas
  const mix = [...a.packages.slice(0, 4)]
  for (let v = 0; v < 2; v++) mix.push({ ...a.packages[0], share: crypto.randomBytes(32).toString('hex') })
  assert.equal(R.openPackages(mix).ok, true)
})

test('la clave K nunca está en lo que se reparte: ni en las partes ni en la copia en claro', () => {
  const a = cuenta()
  const hex = a.K.toString('hex')
  for (const p of a.packages) assert.ok(!JSON.stringify(p).includes(hex))
  assert.ok(!Buffer.from(a.packages[0].blob, 'base64').includes(a.K))
  assert.ok(!a.blob.toString('latin1').includes(a.seed), 'la semilla no está en claro en la copia')
})
