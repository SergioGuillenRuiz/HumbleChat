'use strict'
// El equipo nuevo (RecoverySession) y los amigos (sendHelp) sobre una DHT local real.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { Vault } = require('../src/core/vault')
const backup = require('../src/core/backup')
const R = require('../src/core/recovery')
const { RecoverySession, sendHelp, LIMITS } = require('../src/core/recoverysession')
const { encodeJSON, Decoder } = require('../src/core/frames')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-recs-'))
const vault = new Vault(crypto.randomBytes(32))
let testnet
const dhts = []
const sessions = []
test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const s of sessions.splice(0)) await s.stop().catch(() => {}); for (const d of dhts.splice(0)) await d.destroy().catch(() => {}) })
test.after(async () => { await testnet.destroy() })
const node = () => { const d = testnet.createNode(); dhts.push(d); return d }
async function nueva(limits) {
  const s = new RecoverySession({ dht: node(), limits })
  sessions.push(s)
  await s.start()
  return s
}

function cuenta({ t = 2, n = 3 } = {}) {
  const dir = tmp()
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Ana' }, 'identity')
  const K = crypto.randomBytes(32)
  const blob = backup.createBackup({ identityDir: dir, rooms: [{ key: crypto.randomBytes(32).toString('hex'), name: 'Sala', epoch: 0 }], vault, phrase: R.phraseOf(K), withAvatar: false })
  const id = R.idOfSeed(seed)
  return { seed, id, K, ...R.makePackages({ owner: id, t, n, blob, K }) }
}
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }

test('dos de tres amigos entregan su parte y el equipo nuevo abre la cuenta; el tercero ya no puede (la sesión se cerró)', async () => {
  const a = cuenta()
  const s = await nueva()
  assert.match(s.code, /^([A-Z2-9]{5}-){11}[A-Z2-9]{3}$/)
  const pub = R.decodeCode(s.code)
  assert.ok(pub.equals(s.keyPair.publicKey))
  const events = []
  s.on('progress', (p) => events.push(p))
  const done = new Promise((r) => s.once('done', r))
  const r1 = await sendHelp(node(), pub, a.packages[0], 'Beto')
  assert.equal(r1.done, false)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].progress, [{ set: a.set, owner: a.id, have: 1, need: 2 }])
  assert.deepEqual(events[0].helpers, ['Beto'])
  const r2 = await sendHelp(node(), pub, a.packages[2], 'Carla')
  assert.equal(r2.done, true)
  const res = await done
  assert.equal(res.ok, true)
  assert.equal(res.owner, a.id)
  assert.equal(res.data.identity.seed, a.seed)
  assert.equal(res.K, a.K.toString('hex'))
  await waitFor(() => s.state === 'closed', 8000, 'la sesión se cierra sola al terminar')
  await assert.rejects(() => sendHelp(node(), pub, a.packages[1], 'Dani', { timeout: 4000 }), /No se pudo conectar|cerró/, 'una sesión cerrada ya no contesta')
})

test('una parte falsa entre las buenas no impide recuperar, y la sesión solo termina cuando la copia se abre de verdad', async () => {
  const a = cuenta({ t: 2, n: 4 })
  const s = await nueva()
  const pub = R.decodeCode(s.code)
  const done = new Promise((r) => s.once('done', r))
  const falsa = { ...a.packages[0], share: crypto.randomBytes(32).toString('hex') }
  assert.equal((await sendHelp(node(), pub, falsa, 'Malo')).done, false)
  assert.equal((await sendHelp(node(), pub, a.packages[1], 'Beto')).done, false, 'una falsa y una buena: aún no se puede')
  assert.equal((await sendHelp(node(), pub, a.packages[2], 'Carla')).done, true, 'con la tercera, sí (se prueban combinaciones)')
  const res = await done
  assert.deepEqual(res.from.sort(), [2, 3])
  assert.equal(s.helpers.length, 3)
})

test('lo que no es una parte válida se rechaza sin tumbar la sesión (basura, claves de más, mensajes enormes, dos mensajes)', async () => {
  const a = cuenta()
  const s = await nueva()
  const pub = R.decodeCode(s.code)
  const d = node()
  const raw = (msg, { many = false } = {}) => new Promise((resolve) => {
    const c = d.connect(pub)
    const replies = []
    const dec = new Decoder((m) => replies.push(m), () => {}, () => {})
    c.on('data', (x) => dec.push(x))
    c.on('error', () => {})
    c.on('close', () => resolve(replies))
    c.on('open', () => { for (const m of many ? msg : [msg]) c.write(Buffer.isBuffer(m) ? m : encodeJSON(m)) })
    setTimeout(() => { c.destroy(); resolve(replies) }, 6000)
  })
  assert.deepEqual((await raw({ k: 'help', pkg: { ...a.packages[0], extra: 1 }, name: 'x' }))[0], { k: 'no', why: 'formato' })
  assert.deepEqual((await raw({ k: 'help', pkg: a.packages[0] }))[0], { k: 'no', why: 'formato' }, 'falta el nombre')
  assert.deepEqual((await raw({ k: 'help', pkg: a.packages[0], name: 5 }))[0], { k: 'no', why: 'formato' })
  assert.deepEqual((await raw({ k: 'otra', pkg: a.packages[0], name: 'x' }))[0], { k: 'no', why: 'formato' })
  assert.deepEqual((await raw(null))[0], { k: 'no', why: 'formato' })
  assert.deepEqual((await raw(Buffer.from('basura que no es una trama válida de ningún tipo')))[0] || null, null, 'trama inválida: se corta sin responder')
  // un mensaje demasiado grande: se corta la conexión (no se acumula)
  const big = await raw({ k: 'help', pkg: a.packages[0], name: 'x'.repeat(LIMITS.MAX_BYTES * 2) })
  assert.equal(big.length, 0)
  // dos mensajes en la misma conexión: solo vale el primero
  const dos = await raw([{ k: 'help', pkg: a.packages[0], name: 'Uno' }, { k: 'help', pkg: a.packages[1], name: 'Dos' }], { many: true })
  assert.equal(dos.length, 1)
  assert.deepEqual(s.packages.length, 1, 'solo se guardó la del primer mensaje')
  assert.deepEqual(s.helpers, ['Uno'])
  assert.equal(s.state, 'listening', 'la sesión sigue viva')
  // y después de todo eso, la ayuda de verdad sigue funcionando
  assert.equal((await sendHelp(node(), pub, a.packages[1], 'Beto')).done, true)
})

test('límites: pocas conexiones a la vez, ritmo de conexiones y la sesión caduca sola', async () => {
  const a = cuenta({ t: 4, n: 5 }) // hacen falta 4: con 3 entregas no termina y lo único que corta es el ritmo
  // ritmo: con un máximo de 3 conexiones por minuto, las siguientes se cortan
  const s = new RecoverySession({ dht: node() })
  sessions.push(s)
  s.limits.CONN_PER_MIN = 3
  await s.start()
  const pub = R.decodeCode(s.code)
  const d = node()
  const outcome = []
  for (let i = 0; i < 6; i++) outcome.push(await sendHelp(d, pub, a.packages[i % 5], 'x' + i, { timeout: 5000 }).then(() => 'ok', () => 'cortada'))
  assert.equal(outcome.filter((x) => x === 'ok').length, 3, JSON.stringify(outcome))
  assert.equal(outcome.slice(3).every((x) => x === 'cortada'), true)
  // caducidad: acortada a 600 ms
  const c = await nueva({ SESSION_MS: 600 })
  const closed = new Promise((r) => c.once('closed', r))
  assert.equal(await closed, 'timeout')
  assert.equal(c.state, 'closed')
  // los plazos de la sesión no se pueden ALARGAR
  const largo = new RecoverySession({ dht: node(), limits: { SESSION_MS: 10 ** 12, MAX_CONNS: 1000 } })
  assert.equal(largo.limits.SESSION_MS, LIMITS.SESSION_MS)
  assert.equal(largo.limits.MAX_CONNS, LIMITS.MAX_CONNS)
})

test('solo el equipo nuevo puede contestar: otra sesión con otra clave no recibe lo que se manda al código de esta', async () => {
  const a = cuenta()
  const real = await nueva()
  const impostor = await nueva()
  const pub = R.decodeCode(real.code)
  await sendHelp(node(), pub, a.packages[0], 'Beto')
  assert.equal(real.packages.length, 1)
  assert.equal(impostor.packages.length, 0, 'la sesión de otra clave no se entera')
  // y un código con una sola letra cambiada no conecta con nadie (se detecta antes de intentarlo)
  const mal = real.code.slice(0, 20) + (real.code[20] === 'A' ? 'B' : 'A') + real.code.slice(21)
  assert.throws(() => R.decodeCode(mal), R.RecoveryError)
})

test('sin nadie escuchando en esa clave, el amigo recibe un error claro en el plazo y no se queda colgado', async () => {
  const a = cuenta()
  const pub = crypto.randomBytes(32)
  const t0 = Date.now()
  await assert.rejects(() => sendHelp(node(), pub, a.packages[0], 'Beto', { timeout: 3000 }), /No se pudo conectar/)
  assert.ok(Date.now() - t0 < 12000)
})

test('cada amigo puede ayudar en un momento distinto: las partes recibidas antes se conservan y, con una más, se abre', async () => {
  const a = cuenta({ t: 3, n: 5 })
  // primera sesión: llegan dos partes y se cierra (la persona cerró la aplicación)
  const s1 = await nueva()
  await sendHelp(node(), R.decodeCode(s1.code), a.packages[0], 'Beto')
  await sendHelp(node(), R.decodeCode(s1.code), a.packages[3], 'Carla')
  const guardadas = s1.packages.slice()
  const helpers = s1.helpers.slice()
  await s1.stop()
  // segunda sesión, con OTRO código: arranca con lo que ya había y solo falta una
  const s2 = new RecoverySession({ dht: node(), packages: guardadas, helpers })
  sessions.push(s2)
  const code2 = await s2.start()
  assert.notEqual(code2, s1.code, 'cada sesión tiene su propio código de un solo uso')
  assert.equal(s2.restored, 2)
  assert.deepEqual(s2.progress, [{ set: a.set, owner: a.id, have: 2, need: 3 }])
  assert.deepEqual(s2.helpers, ['Beto', 'Carla'])
  const done = new Promise((r) => s2.once('done', r))
  assert.equal((await sendHelp(node(), R.decodeCode(code2), a.packages[4], 'Dani')).done, true)
  const res = await done
  assert.equal(res.owner, a.id)
  assert.deepEqual(res.from.sort(), [1, 4, 5])
  // lo que se trae de una sesión anterior se vuelve a validar: basura, partes mal formadas o de más no entran
  const s3 = new RecoverySession({ dht: node(), packages: [null, 5, { v: 1 }, { ...guardadas[0], extra: 1 }, guardadas[0]], helpers: [5, null, 'Beto', '\u202eX'] })
  sessions.push(s3)
  await s3.start()
  assert.equal(s3.packages.length, 1)
  assert.equal(s3.restored, 1)
  assert.ok(s3.helpers.includes('Beto'))
  // con lo guardado ya bastando, termina nada más empezar
  const s4 = new RecoverySession({ dht: node(), packages: [a.packages[0], a.packages[1], a.packages[2]] })
  sessions.push(s4)
  const listo = new Promise((r) => s4.once('done', r))
  await s4.start()
  assert.equal((await listo).owner, a.id)
})

test('una sesión no se puede arrancar dos veces y parar es idempotente', async () => {
  const s = await nueva()
  await assert.rejects(() => s.start(), /ya está en marcha/)
  await s.stop()
  await s.stop()
  assert.equal(s.state, 'closed')
})
