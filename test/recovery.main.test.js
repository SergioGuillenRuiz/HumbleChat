'use strict'
// El equipo nuevo en la pantalla de bienvenida (recoverymain.js con un Electron de mentira): las partes que entregan los amigos se
// conservan entre sesiones (cifradas), se confirma «¿es tu cuenta?» antes de escribir nada y descartar lo olvida todo.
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
const { sendHelp } = require('../src/core/recoverysession')
const { createRecoveryMain } = require('../src/main/recoverymain')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-recmain-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }

let testnet
const dhts = []
const mains = []
test.before(async () => { testnet = await createTestnet(3) })
test.afterEach(async () => { for (const m of mains.splice(0)) m.shutdown(); await sleep(200); for (const d of dhts.splice(0)) await d.destroy().catch(() => {}) })
test.after(async () => { await testnet.destroy() })
const friend = () => { const d = testnet.createNode(); dhts.push(d); return d }

/** Un equipo nuevo (sin salas): el cableado de verdad con un Electron de mentira. */
function equipo(dir, vault, applied = []) {
  const store = { locked: false, list: () => [], has: () => false, add: (k) => { applied.push(k); return { id: 'x', key: k } }, setKey: () => {} }
  const m = createRecoveryMain({
    electron: { dialog: {} }, getWin: () => null, getRooms: () => store, getIdentityDir: () => dir, getVault: () => vault,
    getNode: () => null, getActive: () => null, getActiveRoomId: () => null, startAll: async () => { applied.push('startAll') }, send: () => {},
    netOpts: () => ({ bootstrap: testnet.bootstrap, dhtOpts: { host: '127.0.0.1' } })
  })
  mains.push(m)
  return m
}
const status = (m) => m.handlers['recovery:status']()

function cuenta({ t = 3, n = 5 } = {}) {
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const seed = crypto.randomBytes(32).toString('hex')
  vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Ana' }, 'identity')
  const K = crypto.randomBytes(32)
  const blob = backup.createBackup({ identityDir: dir, rooms: [{ key: crypto.randomBytes(32).toString('hex'), name: 'Sala de Ana', epoch: 0 }], vault, phrase: R.phraseOf(K), withAvatar: false })
  const id = R.idOfSeed(seed)
  return { seed, id, K, ...R.makePackages({ owner: id, t, n, blob, K }) }
}

test('las partes que entregan los amigos se conservan al cerrar la aplicación, cifradas, y la sesión siguiente continúa donde se dejó', async () => {
  const a = cuenta()
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const m1 = equipo(dir, vault)
  const { code } = await m1.handlers['recovery:begin']()
  assert.equal(status(m1).state, 'listening')
  await sendHelp(friend(), R.decodeCode(code), a.packages[0], 'Beto')
  await sendHelp(friend(), R.decodeCode(code), a.packages[1], 'Carla')
  await waitFor(() => status(m1).helpers?.length === 2, 10000, 'dos ayudas')
  const file = path.join(dir, 'recovery-pending.json')
  assert.ok(fs.existsSync(file), 'las partes recibidas se guardan')
  const raw = fs.readFileSync(file, 'latin1')
  assert.ok(!raw.includes(a.packages[0].share) && !raw.includes('"share"'), 'y cifradas con la clave de este equipo (no en claro)')
  m1.shutdown() // se cierra la aplicación
  await sleep(300)
  assert.ok(fs.existsSync(file), 'al cerrar se conservan')
  // otra sesión (otro código): ya trae dos partes y solo falta una
  const m2 = equipo(dir, vault)
  const r2 = await m2.handlers['recovery:begin']()
  assert.notEqual(r2.code, code)
  assert.equal(status(m2).restored, 2)
  assert.deepEqual(status(m2).helpers.sort(), ['Beto', 'Carla'])
  assert.deepEqual(status(m2).progress, [{ set: a.set, owner: a.id, have: 2, need: 3 }], 'el progreso sale ya con lo restaurado: llevas 2 de 3')
  await sendHelp(friend(), R.decodeCode(r2.code), a.packages[2], 'Dani')
  await waitFor(() => status(m2).state === 'confirm', 15000, 'con la tercera pide confirmación')
  assert.equal(status(m2).name, 'Ana')
  assert.deepEqual(status(m2).roomNames, ['Sala de Ana'])
})

test('antes de confirmar NO se escribe nada en el equipo; al confirmar se aplica la cuenta y se borran las partes guardadas', async () => {
  const a = cuenta({ t: 2, n: 3 })
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const applied = []
  const m = equipo(dir, vault, applied)
  const { code } = await m.handlers['recovery:begin']()
  await sendHelp(friend(), R.decodeCode(code), a.packages[0], 'Beto')
  await sendHelp(friend(), R.decodeCode(code), a.packages[1], 'Carla')
  await waitFor(() => status(m).state === 'confirm', 15000, 'pide confirmar')
  assert.deepEqual(applied, [], 'ni salas ni arranque antes de confirmar')
  assert.ok(!fs.existsSync(path.join(dir, 'identity.json')), 'ni identidad')
  await m.handlers['recovery:confirm']()
  assert.equal(status(m).state, 'done')
  assert.equal(vault.readJson(path.join(dir, 'identity.json'), 'identity').seed, a.seed)
  assert.ok(applied.includes('startAll'))
  assert.ok(!fs.existsSync(path.join(dir, 'recovery-pending.json')), 'las partes guardadas ya no hacen falta')
  assert.equal(m.mgr.data.adopted.length, 1, 'se recuerda el reparto viejo para retirarlo cuando se prepare otro')
  await assert.rejects(() => m.handlers['recovery:confirm'](), /No hay ninguna cuenta recuperada pendiente/)
})

test('descartar («no es mi cuenta») o cancelar olvida TODO lo recibido, y una cuenta ajena no reaparece en la sesión siguiente', async () => {
  const intruso = cuenta({ t: 2, n: 3 }) // alguien que conocía el código mandó una cuenta suya con partes consistentes
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const m1 = equipo(dir, vault)
  const { code } = await m1.handlers['recovery:begin']()
  await sendHelp(friend(), R.decodeCode(code), intruso.packages[0], 'Falso')
  await sendHelp(friend(), R.decodeCode(code), intruso.packages[1], 'Falso2')
  await waitFor(() => status(m1).state === 'confirm', 15000, 'confirmación')
  await m1.handlers['recovery:cancel']() // «No, descartarla»
  assert.equal(status(m1).state, 'idle')
  assert.ok(!fs.existsSync(path.join(dir, 'recovery-pending.json')), 'no queda nada guardado')
  const m2 = equipo(dir, vault)
  await m2.handlers['recovery:begin']()
  assert.equal(status(m2).restored, undefined, 'la nueva sesión empieza de cero')
  assert.equal(status(m2).state, 'listening', 'y la cuenta descartada no reaparece')
})

test('las partes guardadas caducan a los 7 días y las dañadas se ignoran', async () => {
  const a = cuenta({ t: 2, n: 3 })
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const hace8 = Date.now() - 8 * 24 * 3600 * 1000
  vault.writeJson(path.join(dir, 'recovery-pending.json'), { v: 1, at: hace8, packages: [a.packages[0]], helpers: ['Beto'] }, 'recovery-pending')
  const m1 = equipo(dir, vault)
  await m1.handlers['recovery:begin']()
  assert.equal(status(m1).restored, undefined, 'caducadas: no se usan')
  m1.shutdown()
  vault.writeJson(path.join(dir, 'recovery-pending.json'), { v: 1, at: Date.now(), packages: [a.packages[0], { basura: true }, 5], helpers: [5, 'Beto'] }, 'recovery-pending')
  const m2 = equipo(dir, vault)
  await m2.handlers['recovery:begin']()
  assert.equal(status(m2).restored, 1, 'solo la parte válida')
  m2.shutdown()
  fs.writeFileSync(path.join(dir, 'recovery-pending.json'), 'no es un archivo válido')
  const m3 = equipo(dir, vault)
  await m3.handlers['recovery:begin']()
  assert.equal(status(m3).state, 'listening', 'un archivo dañado no impide recuperar')
})

// ───────────── El diálogo del sistema y los ajustes de lo automático ─────────────

/** Un equipo con ajustes y un diálogo de mentira que apunta con qué opciones se abrió y contesta lo que se le diga. */
function conAjustes(settings = {}, env = {}) {
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const abiertos = []
  const store = { locked: false, list: () => [], has: () => false, add: () => ({ id: 'x' }), setKey: () => {} }
  const dialog = { respuesta: { ok: false, checked: false } } // la ventana de confirmación de mentira: apunta lo que se le enseña y contesta lo que se le diga
  const consent = { ask: async (spec) => { abiertos.push(spec); return dialog.respuesta } }
  const m = createRecoveryMain({
    electron: {}, consent, env, getWin: () => null, getRooms: () => store, getIdentityDir: () => dir, getVault: () => vault,
    getNode: () => null, getActive: () => null, getActiveRoomId: () => null, startAll: async () => {}, send: () => {},
    getSetting: (k) => settings[k], setSettings: (p) => Object.assign(settings, p),
    netOpts: () => ({ bootstrap: testnet.bootstrap, dhtOpts: { host: '127.0.0.1' } })
  })
  mains.push(m)
  return { m, abiertos, dialog, settings }
}
const info = { owner: 'a'.repeat(64), short: 'aaaaaaaa', ownerName: 'Ana', set: 'b'.repeat(32), t: 2, n: 3, inRoom: true }

test('entregar la parte: la confirmación es breve, no pide ninguna casilla y solo «ok: true» cuenta como un sí', async () => {
  const { m, abiertos, dialog } = conAjustes()
  dialog.respuesta = { ok: true, checked: false }
  assert.equal(await m.mgr.confirmHelp(info), true)
  const o = abiertos[0]
  assert.deepEqual([o.confirm, o.cancel, o.icon], ['Entregar mi parte', 'Cancelar', 'key'])
  assert.equal(o.checkbox, undefined, 'sin casilla: un solo gesto')
  assert.equal(o.warning, undefined)
  assert.match(o.question, /Ana/)
  assert.ok(o.points.length <= 3 && o.lead.length <= 200, 'breve: lo importante en tres frases')
  assert.ok(o.points.some((p) => /Ana te lo ha pedido a ti/.test(p.t) && /Si no te suena, cancela/.test(p.t)))
  assert.ok(o.points.some((p) => /Se avisará en la sala/.test(p.t)))
  assert.ok(o.details.some((x) => /dirección IP/.test(x)) && o.details.some((x) => /Código de la persona: aaaaaaaa/.test(x)), 'lo técnico, tras «Más detalles»')
  for (const r of [{ ok: false }, { ok: 1 }, { ok: 'true' }, {}, { ok: null }]) {
    dialog.respuesta = r
    assert.equal(await m.mgr.confirmHelp(info), false, JSON.stringify(r))
  }
  // sin la sala de esa persona se avisa de que no se podrá avisar en ella
  dialog.respuesta = { ok: false }
  await m.mgr.confirmHelp({ ...info, inRoom: false })
  assert.ok(abiertos.at(-1).points.some((p) => p.k === 'warn' && /no se podrá avisar/.test(p.t)))
})

test('lo automático lo gobiernan los ajustes (por defecto activado) y, solo para pruebas, una variable de entorno', async () => {
  const por = conAjustes({})
  assert.equal(por.m.mgr.autoKeep(), true)
  assert.equal(por.m.auto.view().enabled, true)
  const sinGuardar = conAjustes({ recoveryKeep: false })
  assert.equal(sinGuardar.m.mgr.autoKeep(), false, 'apagado: cada petición se pregunta')
  assert.equal(sinGuardar.m.auto.view().enabled, true, 'y no afecta a preparar la tuya')
  const sinPreparar = conAjustes({ recoveryAuto: false })
  assert.equal(sinPreparar.m.mgr.autoKeep(), true)
  assert.equal(sinPreparar.m.auto.view().enabled, false)
  assert.equal(await sinPreparar.m.auto.tick(), 'off')
  const pruebas = conAjustes({}, { HUMBLECHAT_RECOVERY_AUTO: 'off' })
  assert.equal(pruebas.m.mgr.autoKeep(), false)
  assert.equal(pruebas.m.auto.view().enabled, false)
  // los plazos de pruebas solo se acortan
  const corto = conAjustes({}, { HUMBLECHAT_RECOVERY_AUTO_MS: JSON.stringify({ TICK_MS: 100, SETTLE_MS: 10 ** 12 }) })
  assert.equal(corto.m.auto.limits.TICK_MS, 100)
  assert.equal(corto.m.auto.limits.SETTLE_MS, 10 * 60_000)
})

test('el estado que ve la interfaz incluye cómo va lo automático, y «dejar de usarla» apaga el preparado automático (pero no el guardar)', async () => {
  const { m, settings } = conAjustes({})
  const st = await m.handlers['recovery:state']()
  assert.equal(st.owner, null)
  assert.deepEqual(Object.keys(st.auto).sort(), ['candidates', 'enabled', 'state'])
  assert.equal(st.auto.enabled, true)
  await m.handlers['recovery:revoke']()
  assert.equal(settings.recoveryAuto, false)
  assert.equal(settings.recoveryKeep, undefined, 'seguir guardando las partes de los amigos no depende de esto')
  assert.equal((await m.handlers['recovery:state']()).auto.enabled, false)
  assert.equal((await m.handlers['recovery:auto']()).state, 'off')
})
