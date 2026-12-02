'use strict'
// Control remoto en Wayland: el cableado de producción (rcmain.js) con el inyector del portal (contra un portal de mentira sobre un bus
// D-Bus real) y Electron sustituido por dobles. Lo que NO se puede probar aquí es un escritorio real (KDE, GNOME): ver README.
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('child_process')
const { createRemoteControl } = require('../src/main/rcmain')
const P = require('../src/core/rcproto')
const { startDaemon, startFakePortal, startFakeNotifications } = require('./lib.portal')
const { fakeElectron, fakeNode } = require('./lib.rcfake')

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version'], { stdio: 'ignore' }).status === 0
const real = { skip: !hasDaemon && 'sin dbus-daemon' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 4000, what = 'condición') { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(15) } throw new Error('timeout: ' + what) }

const PEER = 'a'.repeat(64)
let daemon; let address; let portal = null
test.before(async () => { if (hasDaemon) ({ daemon, address } = await startDaemon()) })
test.after(() => { portal?.stop(); daemon?.kill() })
const fresh = async (behavior) => { portal?.stop(); await sleep(60); portal = await startFakePortal(address, behavior); return portal }

/** Un anfitrión en «Wayland»: el portal falso, Electron de mentira, un nodo de mentira y una captura que dio el portal de captura. */
const FULL = { w: 1920, h: 1080 } // lo que llega de la pista de vídeo cuando se comparte el monitor entero
function app({ electron: eo, limits } = {}) {
  const { electron, log } = fakeElectron(eo)
  const ui = []
  const node = fakeNode(PEER)
  const room = { id: 'sala-1', name: 'Sala de Beto' }
  const env = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: address, ...(limits ? { HUMBLECHAT_RC_LIMITS: JSON.stringify(limits) } : {}) }
  const rc = createRemoteControl({ electron, send: (t, x) => ui.push([t, x]), getWin: () => null, getNode: () => node, getRoom: () => room, screenInfo: () => null, env, log: () => {}, getSetting: () => true })
  const h = {}
  rc.register((n, fn) => { h[n] = (...a) => fn({}, ...a) })
  const req = (rid = 'b'.repeat(16)) => rc.onNodeMessage(node, room, PEER, { k: 'req', rid })
  return { rc, clipboard: electron.clipboard, node, log, ui, h, req, last: () => [...ui].reverse().find((u) => u[0] === 'rc' && u[1].role === 'host')?.[1], reply: (k) => [...node.sent].reverse().find((m) => m.k === k) }
}

test('solo se cede una pantalla ENTERA (por el TAMAÑO de lo compartido, no por lo que diga Chromium) y un único monitor', real, async () => {
  await fresh({})
  let a = app()
  assert.deepEqual(await a.h['rc:share'](true, null, FULL), { rc: true }, 'el monitor entero (lo medido en un GNOME real: 1920x1080)')
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 1921, h: 1079 }), { rc: true }, 'con 2 px de margen')
  // Chromium da «window:…» y displaySurface «window» a TODA captura del portal: ya no se mira (se probó en un GNOME real)
  assert.match((await a.h['rc:share'](true, 'window:1:0:s', { w: 800, h: 600 })).reason, /pantalla entera/, 'una ventana de otro tamaño no vale')
  assert.match((await a.h['rc:share'](true, null, { w: 1920, h: 1000 })).reason, /pantalla entera/, 'una ventana maximizada con barra de título tampoco')
  assert.match((await a.h['rc:share'](true, null, null)).reason, /pantalla entera/, 'sin saber el tamaño, no')
  assert.match((await a.h['rc:share'](true, null, { w: NaN, h: 1080 })).reason, /pantalla entera/)
  // con escala 1,5 vale el tamaño lógico (1920x1080) o el físico (2880x1620)
  const scaled = { displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5, rotation: 0 }] }
  a = app({ electron: scaled })
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 2880, h: 1620 }), { rc: true })
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 1920, h: 1080 }), { rc: true })
  assert.equal((await a.h['rc:share'](true, null, { w: 2000, h: 1100 })).rc, false)
  // un monitor mayor que el límite pedido llega ENCOGIDO a ese límite (medido: el fotograma real es lo que cuenta, no getSettings)
  const uhd = { displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, rotation: 0 }] } // 4K con escala 200 %
  a = app({ electron: uhd })
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 2560, h: 1440, cw: 2560, ch: 1440 }), { rc: true }, '4K encogido al límite de 2560x1440')
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 3840, h: 2160, cw: 2560, ch: 1440 }), { rc: true }, 'o a su tamaño físico')
  assert.equal((await a.h['rc:share'](true, null, { w: 2560, h: 1440 })).rc, false, 'sin saber el límite pedido, 2560x1440 no es ni lógico ni físico')
  assert.equal((await a.h['rc:share'](true, null, { w: 1280, h: 720, cw: 2560, ch: 1440 })).rc, false, 'una ventana de 720p no vale aunque tenga la misma proporción')
  assert.equal((await a.h['rc:share'](true, null, { w: 2560, h: 1400, cw: 2560, ch: 1440 })).rc, false, 'ni una ventana casi igual de ancha')
  a = app()
  assert.deepEqual(await a.h['rc:share'](true, null, { w: 1920, h: 1080, cw: 2560, ch: 1440 }), { rc: true }, 'el monitor de 1920x1080 con el límite de 2560x1440 NO se agranda (el caso real)')
  assert.equal((await a.h['rc:share'](true, null, { w: 2560, h: 1440, cw: 2560, ch: 1440 })).rc, false, 'getSettings() decía 2560x1440 aunque el monitor mide 1920x1080: eso no vale')
  a = app({ electron: { displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0 }, { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0 }] } })
  assert.match((await a.h['rc:share'](true, null, FULL)).reason, /varios monitores/)
  assert.deepEqual(await a.h['rc:share'](false), { rc: false })
  await fresh({ noRemoteDesktop: true })
  a = app()
  assert.match((await a.h['rc:share'](true, null, FULL)).reason, /RemoteDesktop|wlroots/)
})

test('de punta a punta en Wayland: diálogo propio, diálogo del portal, aviso, entrada con las medidas del portal y cierre de la sesión', real, async () => {
  const f = await fresh({ delay: 120, size: [1920, 1080], streamId: 31 })
  const a = app({ electron: { shortcut: false } }) // y un escritorio que no deja atajos globales
  await a.h['rc:share'](true, null, FULL)
  const p = a.req()
  await until(() => a.log.dialogs.length === 1, 3000, 'diálogo nativo')
  const dlg = a.log.dialogs[0].opts
  assert.match(dlg.detail, /ADEMÁS su propio permiso/); assert.match(dlg.detail, /indicador de pantalla compartida/); assert.equal(dlg.defaultId, 1)
  a.log.dialogs[0].resolve({ response: 0 })
  await p
  await until(() => a.reply('ok'), 6000, 'sesión concedida')
  assert.equal(f.calls('Start').length, 1, 'el portal enseñó su permiso')
  assert.equal(a.last().state, 'active')
  assert.equal(a.log.banners.length, 1)
  assert.equal(a.log.banners[0].o.alwaysOnTop, false, 'en Wayland no se pide «siempre encima» (no existe)')
  assert.deepEqual(a.log.alwaysOnTop, [])
  assert.match(a.log.banners[0].url, /rcbanner\.html\?n=Ana&k=$/, 'sin atajo, el aviso no lo anuncia')
  const sid = a.reply('ok').sid
  await a.rc.onNodeMessage(a.node, { id: 'sala-1', name: 'Sala de Beto' }, PEER, { k: 'in', sid, seq: 0, evs: [{ e: 'm', x: 0.25, y: 0.75 }, { e: 'k', c: 'KeyH', d: 1 }, { e: 'd', b: 2, x: 0.25, y: 0.75 }] })
  await until(() => f.log.filter((l) => l.member.startsWith('Notify')).length >= 4, 3000, 'entrada')
  const m = f.log.filter((l) => l.member === 'NotifyPointerMotionAbsolute')[0].args.slice(2)
  assert.deepEqual(m, [31, 0.25 * 1919, 0.75 * 1079])
  assert.deepEqual(f.log.filter((l) => l.member === 'NotifyPointerButton')[0].args.slice(2), [273, 1], 'botón derecho')
  a.rc.host.stop('host')
  await until(() => f.calls('Session.Close').length === 1, 3000, 'sesión del portal cerrada')
  const ups = f.log.filter((l) => l.member === 'NotifyKeyboardKeycode' || l.member === 'NotifyPointerButton').filter((l) => l.args[3] === 0)
  assert.equal(ups.length, 2, 'la tecla y el botón pulsados se sueltan antes de cerrar')
  assert.equal(a.log.banners[0].dead, true)
})

test('si el monitor que cede el portal no es el que se comparte (otras medidas), no se empieza', real, async () => {
  const f = await fresh({ size: [1280, 720] })
  const a = app()
  await a.h['rc:share'](true, null, FULL)
  const p = a.req()
  await until(() => a.log.dialogs.length === 1, 3000)
  a.log.dialogs[0].resolve({ response: 0 })
  await p
  await until(() => a.reply('no'), 6000, 'respuesta')
  assert.equal(a.reply('no').why, 'error'); assert.equal(a.reply('ok'), undefined)
  assert.equal(a.log.banners.length, 0)
  await until(() => f.calls('Session.Close').length === 1, 3000, 'sesión del portal cerrada')
})

test('si la persona rechaza el permiso del portal: «denied» para el controlador, sin aviso', real, async () => {
  await fresh({ decide: 'deny' })
  const a = app()
  await a.h['rc:share'](true, null, FULL)
  const p = a.req()
  await until(() => a.log.dialogs.length === 1, 3000)
  a.log.dialogs[0].resolve({ response: 0 })
  await p
  await until(() => a.reply('no'), 6000)
  assert.equal(a.reply('no').why, 'denied'); assert.equal(a.log.banners.length, 0)
})

test('si cierran la sesión desde el indicador del sistema, el control se corta', real, async () => {
  const f = await fresh({})
  const a = app()
  await a.h['rc:share'](true, null, FULL)
  const p = a.req()
  await until(() => a.log.dialogs.length === 1, 3000)
  a.log.dialogs[0].resolve({ response: 0 })
  await p
  await until(() => a.reply('ok'), 6000)
  const sid = a.reply('ok').sid
  f.closeFromSystem()
  await sleep(150)
  await a.rc.onNodeMessage(a.node, { id: 'sala-1', name: 'x' }, PEER, { k: 'in', sid, seq: 0, evs: [{ e: 'm', x: 0.1, y: 0.1 }] })
  assert.equal(a.rc.host.state, 'idle'); assert.equal(a.reply('end').why, 'error'); assert.equal(a.log.banners[0].dead, true)
})

test('FUERA de Wayland (X11 y Windows) el atajo de emergencia sigue siendo obligatorio: sin él no se empieza', async () => {
  const { electron, log } = fakeElectron({ shortcut: false })
  const node = fakeNode(PEER); const room = { id: 'sala-1', name: 'Sala' }; const sink = []
  const rc = createRemoteControl({ electron, send: () => {}, getWin: () => null, getNode: () => node, getRoom: () => room, screenInfo: () => ({ displayId: '1' }), sink, env: { HUMBLECHAT_RC_TEST: 'record' }, wayland: false, log: () => {} })
  const h = {}; rc.register((n, fn) => { h[n] = (...a) => fn({}, ...a) })
  assert.deepEqual(await h['rc:share'](true, 'screen:0:0'), { rc: true })
  const p = rc.onNodeMessage(node, room, PEER, { k: 'req', rid: 'b'.repeat(16) })
  await until(() => log.dialogs.length === 1, 3000)
  log.dialogs[0].resolve({ response: 0 })
  await p
  await until(() => node.sent.find((m) => m.k === 'no'), 4000)
  assert.equal(node.sent.find((m) => m.k === 'no').why, 'error'); assert.equal(node.sent.find((m) => m.k === 'ok'), undefined)
  assert.equal(log.banners.length, 0); assert.ok(!sink.some((e) => ['move', 'btn', 'key'].includes(e[0])))
  assert.match(log.dialogs[0].opts.detail, /Ctrl\+Alt\+Mayús\+Esc/); assert.doesNotMatch(log.dialogs[0].opts.detail, /ADEMÁS su propio permiso/)
})

test('Diagnóstico: dice si se puede y, si no, por qué', real, async () => {
  await fresh({})
  let a = app()
  assert.deepEqual(await a.rc.diagnose(), { ok: true, kind: 'Wayland (portal del escritorio)', reason: '' })
  await fresh({ noRemoteDesktop: true })
  a = app()
  const d = await a.rc.diagnose()
  assert.equal(d.ok, false); assert.match(d.reason, /RemoteDesktop|wlroots/)
  a = app({ electron: { displays: [{ id: 1, bounds: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 1, rotation: 0 }, { id: 2, bounds: { x: 10, y: 0, width: 10, height: 10 }, scaleFactor: 1, rotation: 0 }] } })
  await fresh({})
  assert.equal((await a.rc.diagnose()).ok, false)
  void P
})

test('el aviso del escritorio con «Detener»: se enseña al empezar, su botón corta la sesión y se retira al acabar', real, async () => {
  const noti = await startFakeNotifications(address)
  try {
    await fresh({})
    const a = app()
    await a.h['rc:share'](true, null, FULL)
    const p = a.req()
    await until(() => a.log.dialogs.length === 1, 3000)
    a.log.dialogs[0].resolve({ response: 0 })
    await p
    await until(() => a.reply('ok'), 6000, 'sesión')
    await until(() => noti.notifies.length === 1, 4000, 'aviso del escritorio')
    assert.match(noti.notifies[0][3], /Ana está controlando tu pantalla/)
    assert.deepEqual(noti.notifies[0][5], ['stop', 'Detener'])
    noti.action(noti.nextId, 'stop') // la persona pulsa «Detener» en la notificación
    await until(() => a.rc.host.state === 'idle', 4000, 'corta')
    assert.equal(a.reply('end').why, 'host')
    await until(() => noti.closes.length === 1, 4000, 'se retira la notificación')
    assert.equal(noti.closes[0], noti.nextId)
  } finally { noti.stop() }
})

test('portapapeles: en Wayland no se ofrece como anfitrión (una ventana sin foco no puede escribir en el portapapeles; medido en un GNOME real), aunque el ajuste esté activo', () => {
  // (sin portal ni dbus: solo el parámetro `wayland`, que en pruebas se fija a mano para que valga en cualquier sistema)
  const mk = (wayland) => createRemoteControl({ electron: fakeElectron().electron, send: () => {}, getWin: () => null, getNode: () => fakeNode(PEER), getRoom: () => ({ id: 'r', name: 'R' }), screenInfo: () => null, sink: [], env: { HUMBLECHAT_RC_TEST: 'record' }, wayland, log: () => {}, getSetting: () => true })
  const w = mk(true); const x = mk(false)
  assert.equal(w.hostClipOk, false)
  assert.equal(x.hostClipOk, true, 'en X11 y Windows sí')
  w.shutdown(); x.shutdown()
})
