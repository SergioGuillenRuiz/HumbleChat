'use strict'
// Control remoto en Wayland — el inyector del portal (src/main/inject/portal.js) contra un portal de mentira sobre un bus D-Bus REAL.
// El portal falso (test/lib.portal.js, hecho con otra librería) sigue la especificación de xdg-desktop-portal: peticiones con
// «handle_token», respuestas por Request::Response, sesiones y la señal Closed. NO es el portal de KDE o GNOME: lo que sí asegura es la
// secuencia, los tipos y la reacción a todo lo que puede salir mal. La prueba con un escritorio real es aparte (ver README/CLAUDE.md).
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('child_process')
const P = require('../src/core/rcproto')
const { PortalInjector, probe, available, isWayland } = require('../src/main/inject/portal')
const { SessionInjector } = require('../src/main/inject')
const { RcHost } = require('../src/main/remotecontrol')
const { startDaemon, startFakePortal, PATH } = require('./lib.portal')

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version'], { stdio: 'ignore' }).status === 0
const real = { skip: !hasDaemon && 'sin dbus-daemon' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flush = () => new Promise((r) => setImmediate(r))
async function until(fn, ms = 4000, what = 'condición') { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(15) } throw new Error('timeout: ' + what) }

let daemon; let address
const portals = []
test.before(async () => { if (hasDaemon) ({ daemon, address } = await startDaemon()) })
test.after(() => { for (const p of portals) p.stop(); daemon?.kill() })
const fake = async (behavior) => { const f = await startFakePortal(address, behavior); portals.push(f); return f }
const env = () => ({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: address })
// Cada prueba usa su propio nombre de bus: se libera el del portal anterior antes de arrancar otro
const fresh = async (behavior) => { while (portals.length) portals.pop().stop(); await sleep(60); return fake(behavior) }

test('available / isWayland: solo una sesión de Wayland de Linux con bus de sesión', () => {
  assert.equal(isWayland({ XDG_SESSION_TYPE: 'wayland' }), true); assert.equal(isWayland({ WAYLAND_DISPLAY: 'w' }), true); assert.equal(isWayland({ XDG_SESSION_TYPE: 'x11' }), false)
  assert.deepEqual(available({ XDG_SESSION_TYPE: 'wayland', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }, 'linux'), { ok: true })
  assert.equal(available({ XDG_SESSION_TYPE: 'wayland' }, 'linux').ok, false)
  assert.equal(available({ XDG_SESSION_TYPE: 'x11', DBUS_SESSION_BUS_ADDRESS: 'x' }, 'linux').ok, false)
  assert.equal(available({ XDG_SESSION_TYPE: 'wayland', DBUS_SESSION_BUS_ADDRESS: 'x' }, 'win32').ok, false)
})

test('probe: sin abrir sesión ni diálogos dice si el escritorio sirve', real, async () => {
  let f = await fresh({})
  assert.deepEqual(await probe(env()), { ok: true })
  assert.equal(f.calls('CreateSession').length, 0, 'solo lee propiedades: no abre ninguna sesión')
  f = await fresh({ devices: 2 })
  assert.match((await probe(env())).reason, /ratón y el teclado/)
  f = await fresh({ devices: 1 })
  assert.equal((await probe(env())).ok, false)
  f = await fresh({ sources: 2 })
  assert.match((await probe(env())).reason, /monitor/)
  f = await fresh({ noRemoteDesktop: true })
  assert.match((await probe(env())).reason, /RemoteDesktop|wlroots/)
  while (portals.length) portals.pop().stop(); await sleep(80)
  const r = await probe(env()) // nadie ofrece el portal
  assert.equal(r.ok, false); assert.match(r.reason, /xdg-desktop-portal/)
  assert.equal((await probe({ XDG_SESSION_TYPE: 'wayland' })).ok, false)
  void f
})

test('init: la secuencia del portal, con los tipos y las opciones exactas (nada se recuerda)', real, async () => {
  const f = await fresh({ size: [2560, 1440], position: [0, 0], streamId: 91 })
  const inj = new PortalInjector({ env: env() })
  await inj.init()
  try {
    assert.deepEqual(f.log.filter((l) => l.iface).map((l) => l.member), ['CreateSession', 'SelectDevices', 'SelectSources', 'Start'])
    const [cs, sd, ss, st] = f.log
    assert.match(cs.args[0].handle_token, /^hc[0-9a-f]{16}$/); assert.match(cs.args[0].session_handle_token, /^hcs[0-9a-f]{16}$/)
    assert.deepEqual([sd.args[1].types, sd.args[1].persist_mode], [3, 0], 'ratón + teclado, y sin guardar el permiso')
    assert.deepEqual([ss.args[1].types, ss.args[1].multiple, ss.args[1].persist_mode], [1, false, 0], 'un solo monitor y sin guardar el permiso')
    assert.equal(st.args[1], '', 'sin ventana padre')
    assert.ok(new Set(f.log.filter((l) => l.iface).map((l) => l.reqPath)).size === 4, 'cada petición lleva su propio identificador')
    assert.equal(sd.args[0], st.args[0]); assert.match(st.args[0], new RegExp(`^${PATH}/session/`))
    assert.deepEqual(inj.geometry(), { x: 0, y: 0, w: 2560, h: 1440 })
    assert.equal(inj.interactive, true); assert.equal(inj.autorepeat, true)
  } finally { inj.close() }
})

test('la entrada llega al portal con los tipos y valores correctos', real, async () => {
  const f = await fresh({ size: [1920, 1080], streamId: 55 })
  const inj = new PortalInjector({ env: env() })
  await inj.init()
  try {
    inj.moveTo(100.5, 200.25); inj.moveTo(-50, -50); inj.moveTo(99999, 99999)
    inj.button(0, true); inj.button(0, false); inj.button(1, true); inj.button(2, true); inj.button(2, false)
    inj.wheel(0, 2); inj.wheel(-3, 0); inj.wheel(1, -1); inj.wheel(0, 99)
    inj.key(P.KEYS.KeyA, true); inj.key(P.KEYS.KeyA, false); inj.key(P.KEYS.ArrowLeft, true); inj.key(P.KEYS.NumpadEnter, true)
    await until(() => f.log.filter((l) => l.member.startsWith('Notify')).length === 17, 4000, '17 notificaciones')
    const n = f.log.filter((l) => l.member.startsWith('Notify'))
    const sess = f.log[0] && inj.session
    assert.ok(n.every((l) => l.args[0] === sess && typeof l.args[1] === 'object'), 'todas con la sesión y sin opciones')
    const m = (name) => n.filter((l) => l.member === name).map((l) => l.args.slice(2))
    assert.deepEqual(m('NotifyPointerMotionAbsolute'), [[55, 100.5, 200.25], [55, 0, 0], [55, 1919, 1079]], 'con el id del stream y recortado al monitor')
    assert.deepEqual(m('NotifyPointerButton'), [[272, 1], [272, 0], [274, 1], [273, 1], [273, 0]], 'BTN_LEFT, BTN_MIDDLE y BTN_RIGHT de Linux')
    assert.deepEqual(m('NotifyPointerAxisDiscrete'), [[0, 2], [1, -3], [0, -1], [1, 1], [0, 10]], 'eje 0 vertical (positivo = abajo), eje 1 horizontal (primero la vertical)')
    assert.deepEqual(m('NotifyKeyboardKeycode'), [[30, 1], [30, 0], [105, 1], [96, 1]], 'códigos evdev: A=30, ←=105, Intro numérico=96')
    for (const bad of [[NaN, 1], [1, Infinity], ['1', 1]]) assert.throws(() => inj.moveTo(...bad))
    for (const b of [3, -1, 1.5, '0']) assert.throws(() => inj.button(b, true))
    for (const k of [null, { evdev: 0 }, { evdev: 300 }, { evdev: 1.5 }, { sc: 5 }]) assert.throws(() => inj.key(k, true))
  } finally { inj.close() }
})

test('cerrar manda «Close» a la sesión del portal (desaparece el indicador del sistema) y nada más funciona', real, async () => {
  const f = await fresh({})
  const inj = new PortalInjector({ env: env() })
  await inj.init()
  const sess = inj.session
  inj.close()
  await until(() => f.calls('Session.Close').length === 1, 3000, 'Close')
  assert.equal(f.calls('Session.Close')[0].path, sess)
  for (const fn of [() => inj.moveTo(1, 1), () => inj.key(P.KEYS.KeyA, true), () => inj.button(0, true), () => inj.wheel(0, 1)]) assert.throws(fn, (e) => e.name === 'PortalError' && /no está disponible|se perdió la conexión|cerr/.test(e.message), 'falla con un motivo claro, no por accidente')
  inj.close() // repetible
})

test('si la persona rechaza en el diálogo del sistema, init falla con «denied» y no queda nada abierto', real, async () => {
  const f = await fresh({ decide: 'deny' })
  const inj = new PortalInjector({ env: env() })
  await assert.rejects(() => inj.init(), (e) => e.code === 'denied')
  await until(() => f.calls('Session.Close').length === 1, 3000, 'la sesión a medias se cierra')
  assert.throws(() => inj.moveTo(1, 1))
  const g = await fresh({ decide: 'error' })
  await assert.rejects(() => new PortalInjector({ env: env() }).init(), (e) => e.code === 'error')
  void g
})

test('el diálogo tarda: se espera; si no contesta nunca, cerrar corta la espera', real, async () => {
  let f = await fresh({ delay: 400 })
  const inj = new PortalInjector({ env: env() })
  const t = Date.now()
  await inj.init()
  assert.ok(Date.now() - t >= 350, 'esperó a la persona')
  inj.close()
  f = await fresh({ decide: 'hang' })
  const slow = new PortalInjector({ env: env() })
  const p = slow.init()
  p.catch(() => {})
  await until(() => f.calls('Start').length === 1, 3000, 'Start enviado')
  slow.close()
  await assert.rejects(() => p, /cerrado/)
  await until(() => f.calls('Session.Close').length >= 1, 3000, 'Close')
})

test('si el sistema cierra la sesión (indicador de pantalla compartida), el inyector lanza al instante', real, async () => {
  const f = await fresh({})
  const inj = new PortalInjector({ env: env() })
  await inj.init()
  inj.moveTo(10, 10)
  f.closeFromSystem(inj.session)
  await until(() => inj.closed, 3000, 'señal Closed')
  assert.throws(() => inj.moveTo(11, 11), /cerró la sesión/)
  assert.throws(() => inj.key(P.KEYS.KeyA, true), /cerró la sesión/)
  inj.close()
})

test('un fallo del portal en una orden se anota y la siguiente lanza (la sesión se corta)', real, async () => {
  const f = await fresh({ failNotify: 'NotifyPointerButton' })
  const inj = new PortalInjector({ env: env() })
  await inj.init()
  inj.button(0, true) // el error llega después
  await until(() => !!inj.error, 3000, 'error anotado')
  assert.throws(() => inj.moveTo(5, 5))
  void f
  inj.close()
})

test('respuestas raras del portal: sesión ajena, ningún monitor, dos, medidas absurdas o sin teclado', real, async () => {
  for (const [what, behavior, re] of [
    ['sesión ajena', { badSession: true }, /no es nuestra/],
    ['sin monitor', { streams: [] }, /único monitor/],
    ['dos monitores', { streams: [[1, { size: new (require('dbus-next').Variant)('(ii)', [10, 10]) }], [2, {}]] }, /único monitor/],
    ['sin teclado', { devices: 2 }, /ratón y el teclado/],
    ['sin ratón', { devices: 1 }, /ratón y el teclado/]
  ]) {
    await fresh(behavior)
    await assert.rejects(() => new PortalInjector({ env: env() }).init(), re, what)
  }
  const nx = require('dbus-next')
  for (const size of [[0, 0], [-5, 10], [99999999, 10], [0, 1080]]) {
    await fresh({ streams: [[5, { size: new nx.Variant('(ii)', size.map(Math.trunc)), position: new nx.Variant('(ii)', [0, 0]) }]] })
    await assert.rejects(() => new PortalInjector({ env: env() }).init(), /medidas|único/, JSON.stringify(size))
  }
})

test('sin portal o sin bus: init falla rápido con un motivo', real, async () => {
  while (portals.length) portals.pop().stop(); await sleep(80)
  const t = Date.now()
  await assert.rejects(() => new PortalInjector({ env: env() }).init())
  assert.ok(Date.now() - t < 15000)
  await assert.rejects(() => new PortalInjector({ env: { XDG_SESSION_TYPE: 'wayland' } }).init(), /bus de sesión/)
  await assert.rejects(() => new PortalInjector({ env: { XDG_SESSION_TYPE: 'x11', DBUS_SESSION_BUS_ADDRESS: address } }).init(), /Wayland/)
})

// ───────────── Con el anfitrión de verdad ─────────────
function hostRig(f, limits) {
  const r = { dialogs: [], states: [], sent: [], banner: { up: false }, short: { fn: null } }
  const injector = new SessionInjector(env())
  assert.equal(injector.interactive, true); assert.equal(injector.coordSpace, 'stream')
  r.host = new RcHost({
    now: () => Date.now(), injector,
    confirm: (info, signal) => new Promise((resolve) => { r.dialogs.push({ info, resolve }); signal.addEventListener('abort', () => resolve('deny')) }),
    banner: { show: async () => { r.banner.up = true }, hide: () => { r.banner.up = false }, alive: () => r.banner.up },
    shortcut: { register: (fn) => { r.short.fn = fn; return true }, unregister: () => { r.short.fn = null } },
    display: { open: async () => { const g = injector.geometry(); return g ? { map: (x, y) => ({ x: x * (g.w - 1), y: y * (g.h - 1) }), excluded: () => false, stale: () => false } : null } },
    capability: () => ({ ok: true }), limits
  })
  r.host.setSharing(true)
  r.ctx = { id: 's1', name: 'Ana', short: 'aaaa1111', room: 'Sala', inCall: () => true, connected: () => true, send: (m) => { r.sent.push(m); return true } }
  r.peer = 'a'.repeat(64)
  return r
}

test('el anfitrión con el inyector del portal: pedir, aceptar, el portal da su permiso, entrada, parar y se cierra la sesión', real, async () => {
  const f = await fresh({ delay: 150, size: [1920, 1080] })
  const r = hostRig(f)
  const p = r.host.onMessage(r.peer, { k: 'req', rid: 'b'.repeat(16) }, r.ctx)
  await flush(); r.dialogs[0].resolve('allow'); await p
  const ok = r.sent.find((m) => m.k === 'ok')
  assert.ok(ok, 'concedido'); assert.equal(r.host.state, 'active')
  assert.equal(f.calls('Start').length, 1)
  await r.host.onMessage(r.peer, { k: 'in', sid: ok.sid, seq: 0, evs: [{ e: 'm', x: 0.5, y: 0.5 }, { e: 'd', b: 0, x: 0.5, y: 0.5 }, { e: 'k', c: 'KeyH', d: 1 }] }, r.ctx)
  await until(() => f.log.filter((l) => l.member.startsWith('Notify')).length >= 4, 3000, 'entrada en el portal')
  const m = f.log.filter((l) => l.member === 'NotifyPointerMotionAbsolute')[0]
  assert.deepEqual(m.args.slice(2), [77, 0.5 * 1919, 0.5 * 1079])
  r.host.stop('host')
  assert.equal(r.host.state, 'idle')
  await until(() => f.calls('Session.Close').length === 1, 3000, 'cierre de la sesión del portal')
  const rel = f.log.filter((l) => l.member === 'NotifyKeyboardKeycode').map((l) => l.args.slice(2))
  assert.deepEqual(rel.at(-1), [35, 0], 'la tecla pulsada se suelta antes de cerrar')
  assert.equal(r.banner.up, false)
})

test('si la persona rechaza el diálogo del SISTEMA, el controlador recibe «denied» y no queda sesión', real, async () => {
  const f = await fresh({ decide: 'deny' })
  const r = hostRig(f)
  const p = r.host.onMessage(r.peer, { k: 'req', rid: 'b'.repeat(16) }, r.ctx)
  await flush(); r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.sent.find((m) => m.k === 'no').why, 'denied')
  assert.equal(r.sent.find((m) => m.k === 'ok'), undefined); assert.equal(r.banner.up, false)
})

test('si el sistema cierra la sesión mientras se controla, el anfitrión corta y avisa', real, async () => {
  const f = await fresh({})
  const r = hostRig(f)
  const p = r.host.onMessage(r.peer, { k: 'req', rid: 'b'.repeat(16) }, r.ctx)
  await flush(); r.dialogs[0].resolve('allow'); await p
  const ok = r.sent.find((m) => m.k === 'ok')
  f.closeFromSystem()
  await sleep(150)
  await r.host.onMessage(r.peer, { k: 'in', sid: ok.sid, seq: 0, evs: [{ e: 'm', x: 0.1, y: 0.1 }] }, r.ctx)
  assert.equal(r.host.state, 'idle'); assert.equal(r.sent.at(-1).k, 'end'); assert.equal(r.sent.at(-1).why, 'error')
})

test('el diálogo del sistema tiene su propio plazo: el anfitrión no corta antes de que la persona conteste', real, async () => {
  const f = await fresh({ delay: 600 })
  const r = hostRig(f, { START_MS: 100 }) // el plazo de las piezas rápidas es de 100 ms, pero el portal es interactivo
  const p = r.host.onMessage(r.peer, { k: 'req', rid: 'b'.repeat(16) }, r.ctx)
  await flush(); r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'active', 'esperó a la persona, que tardó 600 ms')
  r.host.stop('host')
})
