'use strict'
// El aviso del escritorio con botón «Detener» (src/main/dnotify.js), contra un servicio de notificaciones de mentira sobre un bus real.
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('child_process')
const { StopNotice } = require('../src/main/dnotify')
const { startDaemon, startFakeNotifications } = require('./lib.portal')

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version'], { stdio: 'ignore' }).status === 0
const real = { skip: !hasDaemon && 'sin dbus-daemon' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 3000, what = 'condición') { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(15) } throw new Error('timeout: ' + what) }

let daemon; let address
test.before(async () => { if (hasDaemon) ({ daemon, address } = await startDaemon()) })
test.after(() => daemon?.kill())

test('se enseña crítico y con el botón «Detener»; el botón para y solo el nuestro', real, async () => {
  const f = await startFakeNotifications(address)
  const stops = []
  const n = new StopNotice({ env: { DBUS_SESSION_BUS_ADDRESS: address }, onStop: () => stops.push(1) })
  try {
    assert.equal(await n.show({ title: 'Ana está controlando tu pantalla', body: 'Para cortarlo ya, pulsa «Detener».' }), true)
    const [app, replaces, icon, title, body, actions, hints, timeout] = f.notifies[0]
    assert.equal(app, 'HumbleChat'); assert.equal(replaces, 0); assert.equal(icon, 'dialog-warning')
    assert.equal(title, 'Ana está controlando tu pantalla'); assert.match(body, /Detener/)
    assert.deepEqual(actions, ['stop', 'Detener'])
    assert.equal(hints.urgency, 2, 'crítico: no desaparece solo'); assert.equal(hints.resident, true)
    assert.equal(timeout, 0, 'sin caducidad')
    f.action(41, 'stop'); f.action(n.id, 'otra'); f.action(9999, 'stop') // la de otra aplicación y otra acción no cuentan
    await sleep(200)
    assert.equal(stops.length, 0)
    f.action(n.id, 'stop')
    await until(() => stops.length === 1, 3000, 'el botón para')
    n.close()
    await until(() => f.closes.length === 1, 3000, 'CloseNotification')
    assert.equal(f.closes[0], n.id)
    f.action(n.id, 'stop'); await sleep(200)
    assert.equal(stops.length, 1, 'cerrado el aviso, el botón ya no hace nada')
  } finally { n.close(); f.stop() }
})

test('sin servicio de notificaciones o sin bus de sesión no pasa nada: devuelve false y rápido', real, async () => {
  await sleep(100)
  const t = Date.now()
  const n = new StopNotice({ env: { DBUS_SESSION_BUS_ADDRESS: address }, onStop: () => {} })
  assert.equal(await n.show({ title: 'x', body: 'y' }), false)
  assert.ok(Date.now() - t < 4000)
  n.close()
  assert.equal(await new StopNotice({ env: {}, onStop: () => {} }).show({ title: 'x', body: 'y' }), false)
  assert.equal(await new StopNotice({ env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/no/existe' }, onStop: () => {} }).show({ title: 'x', body: 'y' }), false)
})
