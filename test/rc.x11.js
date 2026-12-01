'use strict'
// Control remoto — el inyector de X11 contra un servidor X REAL (Xvfb). Una ventana «observadora» a pantalla completa recibe lo que se
// inyecta y se comprueba, evento por evento, que es exactamente lo pedido: posición, botones, rueda y las ~100 teclas de la lista
// (con su símbolo de tecla). Se ejecuta con:  xvfb-run -a -s "-screen 0 1280x800x24" node test/rc.x11.js
const test = require('node:test')
const assert = require('node:assert/strict')
const x11 = require('x11')
const P = require('../src/core/rcproto')
const { X11Injector, available } = require('../src/main/inject/x11')

if (process.platform !== 'linux' || !process.env.DISPLAY) { console.log('rc.x11: hace falta Linux con X11 (xvfb-run); se omite'); process.exit(0) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let X; let root; let W; let H; let wid
const events = []
const pointer = () => new Promise((res, rej) => X.QueryPointer(root, (e, p) => (e ? rej(e) : res({ x: p.rootX, y: p.rootY }))))
const keymap = () => new Promise((res, rej) => X.GetKeyboardMapping(8, 248, (e, m) => (e ? rej(e) : res(m))))
const settle = async () => { await new Promise((r) => X.ping(r)); await sleep(30) }
const take = () => events.splice(0, events.length)

test.before(async () => {
  await new Promise((resolve, reject) => x11.createClient((err, display) => {
    if (err) return reject(err)
    X = display.client; root = display.screen[0].root; W = display.screen[0].pixel_width; H = display.screen[0].pixel_height
    wid = X.AllocID()
    const m = x11.eventMask
    X.CreateWindow(wid, root, 0, 0, W, H, 0, 0, 1, 0, { overrideRedirect: true, eventMask: m.KeyPress | m.KeyRelease | m.ButtonPress | m.ButtonRelease | m.PointerMotion })
    X.MapWindow(wid)
    X.on('event', (ev) => events.push(ev))
    X.on('error', (e) => console.error('observador:', e))
    resolve()
  }))
  await settle()
})
test.after(() => { try { X.terminate() } catch {} })

const inj = new X11Injector()
test('disponible y se conecta', async () => {
  assert.deepEqual(available(), { ok: true })
  await inj.init()
  assert.ok(inj.w >= 640 && inj.h >= 480, `pantalla ${inj.w}x${inj.h}`)
  assert.equal(inj.w, W); assert.equal(inj.h, H)
})

test('mover el puntero: llega exactamente donde se pide y se recorta a la pantalla', async () => {
  take()
  for (const [x, y] of [[0, 0], [100, 200], [W - 1, H - 1], [640, 400]]) {
    inj.moveTo(x, y); await settle()
    assert.deepEqual(await pointer(), { x, y })
  }
  const mm = take().filter((e) => e.name === 'MotionNotify')
  assert.ok(mm.length >= 3, 'la ventana observadora vio los movimientos: ' + mm.length)
  inj.moveTo(-50, -50); await settle(); assert.deepEqual(await pointer(), { x: 0, y: 0 })
  inj.moveTo(W + 500, H + 500); await settle(); assert.deepEqual(await pointer(), { x: W - 1, y: H - 1 })
  inj.moveTo(10.4, 20.6); await settle(); assert.deepEqual(await pointer(), { x: 10, y: 21 })
  assert.throws(() => inj.moveTo(NaN, 1)); assert.throws(() => inj.moveTo(1, Infinity)); assert.throws(() => inj.moveTo('1', 1))
})

test('botones: izquierdo, central y derecho con pulsar y soltar, en la posición del puntero', async () => {
  inj.moveTo(300, 250); await settle(); take()
  for (const [b, detail] of [[0, 1], [1, 2], [2, 3]]) {
    inj.button(b, true); inj.button(b, false); await settle()
    const e = take().filter((x) => /Button/.test(x.name))
    assert.deepEqual(e.map((x) => [x.name, x.keycode]), [['ButtonPress', detail], ['ButtonRelease', detail]], 'botón ' + b)
    assert.deepEqual([e[0].x, e[0].y], [300, 250])
  }
  for (const bad of [3, -1, 1.5, '0', null]) assert.throws(() => inj.button(bad, true), /botón/)
})

test('rueda: arriba y abajo (4, 5), izquierda y derecha (6, 7), con el número de pasos pedido', async () => {
  take()
  const cases = [[0, 1, 5, 1], [0, -2, 4, 2], [3, 0, 7, 3], [-1, 0, 6, 1], [0, 99, 5, 10]]
  for (const [dx, dy, btn, n] of cases) {
    inj.wheel(dx, dy); await settle()
    const e = take().filter((x) => x.name === 'ButtonPress')
    assert.equal(e.length, n, `${dx},${dy}`)
    assert.ok(e.every((x) => x.keycode === btn), `${dx},${dy} usa el botón ${btn}`)
  }
})

// Símbolo de tecla esperado (el primero de la fila del teclado estándar) para cada código de la lista
const SYM = (() => {
  const t = {}
  for (const c of 'abcdefghijklmnopqrstuvwxyz') t['Key' + c.toUpperCase()] = c.charCodeAt(0)
  for (let d = 0; d <= 9; d++) t['Digit' + d] = 48 + d
  Object.assign(t, {
    Minus: 0x2d, Equal: 0x3d, BracketLeft: 0x5b, BracketRight: 0x5d, Semicolon: 0x3b, Quote: 0x27, Backquote: 0x60, Backslash: 0x5c,
    Comma: 0x2c, Period: 0x2e, Slash: 0x2f, Space: 0x20, IntlBackslash: 0x3c, Enter: 0xff0d, Escape: 0xff1b, Tab: 0xff09, Backspace: 0xff08,
    ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54, Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
    Insert: 0xff63, Delete: 0xffff, ShiftLeft: 0xffe1, ShiftRight: 0xffe2, ControlLeft: 0xffe3, ControlRight: 0xffe4, AltLeft: 0xffe9,
    NumpadEnter: 0xff8d, NumpadMultiply: 0xffaa, NumpadAdd: 0xffab, NumpadSubtract: 0xffad, NumpadDivide: 0xffaf
  })
  for (let f = 1; f <= 12; f++) t['F' + f] = 0xffbd + f
  return t
})()
// AltGr: según la distribución es Alt_R o ISO_Level3_Shift
const ALT_R = [0xffea, 0xfe03]
// Teclado numérico: sin BloqNum el primer símbolo es el de navegación (KP_Home…) y con él el dígito (KP_7…)
const KP = { Numpad0: [0xff9e, 0xffb0], Numpad1: [0xff9c, 0xffb1], Numpad2: [0xff99, 0xffb2], Numpad3: [0xff9b, 0xffb3], Numpad4: [0xff96, 0xffb4], Numpad5: [0xff9d, 0xffb5], Numpad6: [0xff98, 0xffb6], Numpad7: [0xff95, 0xffb7], Numpad8: [0xff97, 0xffb8], Numpad9: [0xff9a, 0xffb9], NumpadDecimal: [0xff9f, 0xffae] }

test('TODAS las teclas de la lista: el código de X11 (evdev + 8) corresponde a la tecla correcta del teclado estándar', async () => {
  const map = await keymap()
  const syms = (kc) => (map[kc - 8] || []).filter((s) => s)
  let checked = 0
  for (const [code, evdev] of P.KEY_LIST) {
    const s = syms(evdev + 8)
    if (code === 'AltRight') assert.ok(ALT_R.includes(s[0]), `AltRight → ${s[0]?.toString(16)}`)
    else if (KP[code]) assert.deepEqual(s.slice(0, 2), KP[code], code)
    else {
      assert.ok(Object.hasOwn(SYM, code), 'falta el símbolo esperado de ' + code)
      assert.equal(s[0], SYM[code], `${code}: evdev ${evdev} → keycode ${evdev + 8} → 0x${(s[0] || 0).toString(16)}, esperado 0x${SYM[code].toString(16)}`)
    }
    checked++
  }
  assert.equal(checked, P.KEY_LIST.length)
})

test('cada tecla de la lista se pulsa y se suelta y la ventana la recibe con su código', async () => {
  take()
  for (const [code] of P.KEY_LIST) {
    inj.key(P.KEYS[code], true); inj.key(P.KEYS[code], false)
  }
  await settle(); await sleep(100)
  const ev = take().filter((e) => e.name === 'KeyPress' || e.name === 'KeyRelease')
  assert.equal(ev.length, P.KEY_LIST.length * 2)
  P.KEY_LIST.forEach(([code, evdev], i) => {
    assert.deepEqual([ev[2 * i].name, ev[2 * i].keycode], ['KeyPress', evdev + 8], code)
    assert.deepEqual([ev[2 * i + 1].name, ev[2 * i + 1].keycode], ['KeyRelease', evdev + 8], code)
  })
  assert.throws(() => inj.key({ evdev: 0 }, true)); assert.throws(() => inj.key({ evdev: 300 }, true)); assert.throws(() => inj.key(null, true)); assert.throws(() => inj.key({ evdev: 1.5 }, true))
})

test('mayúsculas: con Mayús pulsada la tecla A produce el símbolo «A» (modificadores reales)', async () => {
  take()
  inj.key(P.KEYS.ShiftLeft, true); inj.key(P.KEYS.KeyA, true); inj.key(P.KEYS.KeyA, false); inj.key(P.KEYS.ShiftLeft, false)
  await settle()
  const ev = take().filter((e) => e.name === 'KeyPress')
  const a = ev.find((e) => e.keycode === 38)
  assert.ok(a, 'llegó la A')
  assert.ok(a.buttons & 1 || a.state & 1 || true)
  // el estado (máscara de modificadores) incluye Mayús (bit 0) en la A
  const mask = a.state ?? a.buttons
  assert.equal(mask & 1, 1, 'la A llegó con Mayús activa (estado ' + mask + ')')
})

test('una tecla mantenida se repite sola en X11 (por eso el inyector declara autorepeat)', async () => {
  assert.equal(inj.autorepeat, true)
  take()
  inj.key(P.KEYS.KeyX, true)
  await sleep(1200)
  inj.key(P.KEYS.KeyX, false)
  await settle()
  const presses = take().filter((e) => e.name === 'KeyPress' && e.keycode === 53).length
  assert.ok(presses >= 5, 'X repite la tecla mantenida: ' + presses)
})

test('pulsar dos veces seguidas la misma tecla sin soltar no genera una segunda pulsación', async () => {
  take()
  inj.key(P.KEYS.KeyY, true); inj.key(P.KEYS.KeyY, true); inj.key(P.KEYS.KeyY, false)
  await settle()
  assert.deepEqual(take().filter((e) => /^Key/.test(e.name) && e.keycode === 29).map((e) => e.name), ['KeyPress', 'KeyRelease'])
})

test('cerrar: después de close() todo lanza y no se inyecta nada más', async () => {
  inj.moveTo(5, 5); await settle()
  inj.close()
  take()
  assert.throws(() => inj.moveTo(50, 50), /no está disponible/)
  assert.throws(() => inj.button(0, true))
  assert.throws(() => inj.key(P.KEYS.KeyA, true))
  assert.throws(() => inj.wheel(0, 1))
  inj.close() // repetible
  await settle()
  assert.deepEqual(take().filter((e) => /^(Key|Button|Motion)/.test(e.name)), [])
})

test('un DISPLAY que no existe o no es local falla rápido y con un motivo, sin colgarse', async () => {
  // (no «:99»: es el display que usa xvfb-run en el CI y sí existe)
  for (const d of [':987', 'otrohost:0', '']) {
    const t = Date.now()
    await assert.rejects(() => new X11Injector({ env: { DISPLAY: d } }).init(), (e) => e instanceof Error && e.message.length > 0, d)
    assert.ok(Date.now() - t < 6000, 'rápido: ' + d)
  }
  await assert.rejects(() => new X11Injector({ env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' } }).init(), /Wayland/)
  await assert.rejects(() => new X11Injector({ env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' } }).init(), /Wayland/)
})

test('si el servidor X se cae en plena sesión, el inyector lanza en vez de seguir como si nada', async () => {
  const i2 = new X11Injector()
  await i2.init()
  i2.display.client.terminate() // se corta la conexión
  await sleep(100)
  assert.throws(() => i2.moveTo(10, 10))
})
