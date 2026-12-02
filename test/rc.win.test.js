'use strict'
// Control remoto — inyector de Windows. No se puede llamar a user32 desde aquí, así que se comprueba TODO lo demás: el formato exacto de
// las estructuras INPUT (contra una definición de koffi con las mismas reglas de alineación de Windows de 64 bits), la traducción de
// cada orden y que cualquier fallo del sistema LANZA. La llamada real a SendInput se prueba en Windows (CI de windows-latest).
const test = require('node:test')
const assert = require('node:assert/strict')
const W = require('../src/main/inject/win32')
const P = require('../src/core/rcproto')

const rd = (b) => ({
  type: b.readUInt32LE(0), pad: b.readUInt32LE(4),
  // vista de teclado
  wVk: b.readUInt16LE(8), wScan: b.readUInt16LE(10), kFlags: b.readUInt32LE(12), kTime: b.readUInt32LE(16), kExtra: b.readBigUInt64LE(24),
  // vista de ratón
  dx: b.readInt32LE(8), dy: b.readInt32LE(12), mData: b.readInt32LE(16), mFlags: b.readUInt32LE(20), mTime: b.readUInt32LE(24), mExtra: b.readBigUInt64LE(32)
})

test('el tamaño y los desplazamientos de INPUT son los de Windows de 64 bits (comprobado con koffi y las mismas reglas de alineación)', () => {
  const koffi = require('koffi')
  const MI = koffi.struct('T_MOUSEINPUT', { dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' })
  const KI = koffi.struct('T_KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' })
  const U = koffi.union('T_INPUT_U', { mi: MI, ki: KI })
  const INPUT = koffi.struct('T_INPUT', { type: 'uint32', u: U })
  assert.equal(koffi.sizeof(INPUT), W.INPUT_SIZE, 'sizeof(INPUT) = 40')
  assert.equal(koffi.offsetof(INPUT, 'type'), 0)
  assert.equal(koffi.offsetof(INPUT, 'u'), 8)
  assert.equal(koffi.offsetof(MI, 'dx'), 0); assert.equal(koffi.offsetof(MI, 'dy'), 4); assert.equal(koffi.offsetof(MI, 'mouseData'), 8)
  assert.equal(koffi.offsetof(MI, 'dwFlags'), 12); assert.equal(koffi.offsetof(MI, 'time'), 16); assert.equal(koffi.offsetof(MI, 'dwExtraInfo'), 24)
  assert.equal(koffi.offsetof(KI, 'wVk'), 0); assert.equal(koffi.offsetof(KI, 'wScan'), 2); assert.equal(koffi.offsetof(KI, 'dwFlags'), 4)
  assert.equal(koffi.offsetof(KI, 'time'), 8); assert.equal(koffi.offsetof(KI, 'dwExtraInfo'), 16)
  // y los Buffer que monta el inyector, decodificados con esa definición, dicen lo que deben
  const k = koffi.decode(W.packKey(0x1e, 1, false), INPUT)
  assert.equal(k.type, 1); assert.equal(k.u.ki.wVk, 0); assert.equal(k.u.ki.wScan, 0x1e)
  assert.equal(k.u.ki.dwFlags, W.KEY.scan | W.KEY.ext | W.KEY.up)
  const m = koffi.decode(W.packMouse(W.MOUSE.wheel, -240), INPUT)
  assert.equal(m.type, 0); assert.equal(m.u.mi.dwFlags, W.MOUSE.wheel); assert.equal(m.u.mi.mouseData | 0, -240)
})

test('packKey: por código de exploración, con la marca de extendida y de soltar', () => {
  const down = rd(W.packKey(0x1e, 0, true))
  assert.deepEqual([down.type, down.wVk, down.wScan, down.kFlags, down.kTime, down.kExtra], [1, 0, 0x1e, 0x0008, 0, 0n])
  const upExt = rd(W.packKey(0x4b, 1, false))
  assert.deepEqual([upExt.wScan, upExt.kFlags], [0x4b, 0x0008 | 0x0001 | 0x0002])
  for (const bad of [0, -1, 256, 1.5, NaN, '30', null, undefined]) assert.throws(() => W.packKey(bad, 0, true), /tecla/)
})

test('packMouse: banderas y dato de la rueda con signo, el resto a cero', () => {
  const b = rd(W.packMouse(W.MOUSE.ldown))
  assert.deepEqual([b.type, b.mFlags, b.mData, b.dx, b.dy, b.mTime, b.mExtra], [0, 2, 0, 0, 0, 0, 0n])
  assert.equal(rd(W.packMouse(W.MOUSE.wheel, -360)).mData, -360)
  assert.equal(rd(W.packMouse(W.MOUSE.hwheel, 120)).mData, 120)
})

test('toda la lista de teclas se traduce a su código de exploración y a su marca de extendida', () => {
  for (const [code, , sc, ext = 0] of P.KEY_LIST) {
    const k = P.KEYS[code]
    const b = rd(W.packKey(k.sc, k.ext, true))
    assert.equal(b.wScan, sc, code)
    assert.equal(!!(b.kFlags & W.KEY.ext), !!ext, code)
    assert.equal(b.wVk, 0, 'nunca por código virtual')
  }
})

// ───────────── El inyector con un koffi de mentira ─────────────
function fake(over = {}) {
  const log = []
  const state = { x: 100, y: 200, sendRet: 1, setRet: 1, getRet: 1, vs: [0, 0, 1920, 1080], sticky: false, fg: { w: 1 }, fgPid: 4242, openFail: false, tokDenied: false, fgElev: false, selfElev: false, tiRet: 1 }
  Object.assign(state, over)
  const koffi = {
    struct: () => ({}),
    load: (dll) => { log.push(['load', dll]); return { func: (proto) => {
      const name = /(\w+)\(/.exec(proto)[1]
      return {
        SendInput: (n, buf, cb) => { log.push(['send', n, cb, Buffer.from(buf)]); return state.sendRet },
        SetCursorPos: (x, y) => { log.push(['set', x, y]); if (!state.sticky) { state.x = x; state.y = y } return state.setRet },
        GetCursorPos: (pt) => { pt.x = state.x; pt.y = state.y; return state.getRet },
        GetSystemMetrics: (i) => state.vs[i - 76],
        GetForegroundWindow: () => state.fg,
        GetWindowThreadProcessId: (h, pid) => { pid[0] = state.fgPid; return 1 },
        OpenProcess: () => (state.openFail ? null : { other: true }),
        CloseHandle: () => { log.push(['close']); return 1 },
        GetCurrentProcess: () => ({ self: true }),
        OpenProcessToken: (proc, acc, tok) => { if (!proc.self && state.tokDenied) return 0; tok[0] = { self: !!proc.self }; return 1 },
        GetTokenInformation: (tok, cls, info) => { info[0] = (tok.self ? state.selfElev : state.fgElev) ? 1 : 0; return state.tiRet }
      }[name]
    } } }
  }
  return { koffi, log, state }
}
const mk = (f, o = {}) => new W.Win32Injector({ koffi: f.koffi, platform: 'win32', arch: 'x64', ...o })

test('se niega a funcionar fuera de Windows o en 32 bits', async () => {
  await assert.rejects(() => new W.Win32Injector({ platform: 'linux', arch: 'x64', koffi: fake().koffi }).init(), /Windows/)
  await assert.rejects(() => new W.Win32Injector({ platform: 'win32', arch: 'ia32', koffi: fake().koffi }).init(), /64 bits/)
  await assert.rejects(() => new W.Win32Injector({ platform: 'darwin', arch: 'arm64', koffi: fake().koffi }).init(), /Windows/)
  assert.deepEqual(W.available('win32', 'x64'), { ok: true })
})

test('init: carga user32, hace la autoprueba sin mover el puntero y declara que no repite teclas', async () => {
  const f = fake(); const inj = mk(f)
  await inj.init()
  assert.deepEqual(f.log[0], ['load', 'user32.dll'])
  assert.deepEqual(f.log.filter((l) => l[0] === 'set'), [['set', 100, 200]], 'solo se vuelve a poner donde estaba')
  assert.equal(inj.autorepeat, false)
  assert.deepEqual(await inj.cursor(), { x: 100, y: 200 })
})

test('init falla si el sistema no deja o no responde con coherencia (falla cerrado)', async () => {
  await assert.rejects(() => mk(fake({ getRet: 0 })).init(), /leer el puntero/)
  await assert.rejects(() => mk(fake({ setRet: 0 })).init(), /mover el puntero/)
  const f = fake()
  let n = 0
  const orig = f.koffi.load
  f.koffi.load = (d) => { const lib = orig(d); const fn = lib.func; lib.func = (p) => { const g = fn(p); return /GetCursorPos/.test(p) ? (pt) => { const r = g(pt); if (++n === 2) pt.x += 7; return r } : g }; return lib }
  await assert.rejects(() => mk(f).init(), /no se quedó donde se puso/)
  await assert.rejects(() => mk(fake({ vs: [0, 0, 0, 0] })).init(), /escritorio/)
  const noLib = { struct: () => ({}), load: () => { throw new Error('user32 no existe') } }
  await assert.rejects(() => mk({ koffi: noLib }).init(), /user32/)
})

test('moveTo: coordenadas del escritorio virtual (con monitores a la izquierda, negativas) y recorte', async () => {
  const f = fake({ vs: [-1920, -200, 3840, 1280] }); const inj = mk(f); await inj.init(); f.log.length = 0
  inj.moveTo(10.6, 20.2); inj.moveTo(-5000, 5000); inj.moveTo(99999, -99999); inj.moveTo(-1920, -200)
  assert.deepEqual(f.log.filter((l) => l[0] === 'set').map((l) => [l[1], l[2]]), [[11, 20], [-1920, 1079], [1919, -200], [-1920, -200]])
  assert.throws(() => inj.moveTo(NaN, 0), /posición/); assert.throws(() => inj.moveTo(0, Infinity), /posición/); assert.throws(() => inj.moveTo('5', 0), /posición/)
})

test('botones y rueda: banderas correctas, un evento por llamada y signo de la rueda de Windows', async () => {
  const f = fake(); const inj = mk(f); await inj.init(); f.log.length = 0
  for (const [b, dn, up] of [[0, 0x2, 0x4], [1, 0x20, 0x40], [2, 0x8, 0x10]]) {
    inj.button(b, true); inj.button(b, false)
    const s = f.log.filter((l) => l[0] === 'send').splice(-2).map((l) => rd(l[3]).mFlags)
    assert.deepEqual(s, [dn, up], 'botón ' + b)
  }
  for (const l of f.log.filter((x) => x[0] === 'send')) { assert.equal(l[1], 1); assert.equal(l[2], 40) }
  f.log.length = 0
  inj.wheel(0, 2); inj.wheel(0, -1); inj.wheel(3, 0); inj.wheel(-1, 0); inj.wheel(0, 99)
  const w = f.log.filter((l) => l[0] === 'send').map((l) => { const d = rd(l[3]); return [d.mFlags, d.mData] })
  assert.deepEqual(w, [[0x800, -240], [0x800, 120], [0x1000, 360], [0x1000, -120], [0x800, -1200]], 'abajo = negativo en Windows; derecha = positivo')
  for (const bad of [3, -1, 1.5, '0', null]) assert.throws(() => inj.button(bad, true), /botón/)
})

test('teclas: por código de exploración, extendidas y soltar', async () => {
  const f = fake(); const inj = mk(f); await inj.init(); f.log.length = 0
  inj.key(P.KEYS.KeyA, true); inj.key(P.KEYS.KeyA, false); inj.key(P.KEYS.ArrowLeft, true); inj.key(P.KEYS.ControlRight, false)
  const k = f.log.filter((l) => l[0] === 'send').map((l) => { const d = rd(l[3]); return [d.type, d.wScan, d.kFlags] })
  assert.deepEqual(k, [[1, 0x1e, 0x8], [1, 0x1e, 0xa], [1, 0x4b, 0x9], [1, 0x1d, 0xb]])
  assert.throws(() => inj.key(null, true)); assert.throws(() => inj.key({ sc: 0 }, true)); assert.throws(() => inj.key({ evdev: 30 }, true))
})

test('si Windows rechaza la entrada (UAC, ventana de administrador, bloqueo), LANZA y no se queda a medias', async () => {
  const f = fake(); const inj = mk(f); await inj.init()
  f.state.sendRet = 0
  assert.throws(() => inj.button(0, true), /rechaz/)
  assert.throws(() => inj.key(P.KEYS.KeyA, true), /rechaz/)
  assert.throws(() => inj.wheel(0, 1), /rechaz/)
  f.state.setRet = 0
  assert.throws(() => inj.moveTo(5, 5), /mover/)
})

test('cerrar: después nada se inyecta y se puede repetir; y se puede volver a iniciar (cada sesión hace init y close)', async () => {
  const f = fake(); const inj = mk(f); await inj.init()
  inj.close(); inj.close()
  for (const fn of [() => inj.moveTo(1, 1), () => inj.button(0, true), () => inj.wheel(0, 1), () => inj.key(P.KEYS.KeyA, true)]) assert.throws(fn, /no está disponible/)
  await assert.rejects(() => inj.cursor(), /no está disponible/)
  const again = mk(f); await again.init() // mismo koffi: no vuelve a definir los tipos (koffi lanzaría «duplicado»)
  again.moveTo(3, 3)
  const real = require('koffi')
  const a = mk({ koffi: real }); const b = mk({ koffi: real })
  if (process.platform === 'win32') { // aquí user32 sí existe: los dos inician bien y cierran
    await a.init(); await b.init(); a.close(); b.close()
  } else {
    await assert.rejects(() => a.init(), (e) => /user32|dll|load/i.test(e.message) || e instanceof Error) // en Linux no hay user32: falla limpio
    await assert.rejects(() => b.init(), (e) => e instanceof Error)
  }
})

// ───────────── Ventana de administrador / pantalla de UAC ─────────────
test('blocked(): una ventana normal deja pasar; una de administrador, no (y se cierran los manejadores)', async () => {
  const f = fake(); const inj = mk(f); await inj.init()
  assert.equal(inj.blocked(), null, 'ventana normal')
  f.state.fgElev = true
  assert.equal(inj.blocked(), 'elevated')
  assert.ok(f.log.filter((l) => l[0] === 'close').length >= 2, 'cierra el manejador del proceso y el de su token')
  f.state.fgElev = false; f.state.tokDenied = true // ni siquiera deja mirar su token: es de otro nivel
  assert.equal(inj.blocked(), 'elevated')
  f.state.tokDenied = false; f.state.openFail = true // ni abrir el proceso
  assert.equal(inj.blocked(), 'elevated')
  f.state.openFail = false
  assert.equal(inj.blocked(), null)
})

test('blocked(): si este programa ya va como administrador, solo cuenta el escritorio seguro', async () => {
  const f = fake({ selfElev: true, fgElev: true }); const inj = mk(f); await inj.init()
  assert.equal(inj.blocked(), null)
  f.state.fg = null
  assert.equal(inj.blocked(), null, 'un instante sin ventana no es nada')
  assert.equal(inj.blocked(), 'secure', 'pero si sigue sin haberla, es la pantalla de permisos o el bloqueo')
  f.state.fg = { w: 2 }
  assert.equal(inj.blocked(), null)
  f.state.fg = null
  assert.equal(inj.blocked(), null, 'el contador de «sin ventana» se reinicia al volver una')
})

test('blocked(): nunca lanza (una función del sistema que falla = no se sabe) y tras cerrar siempre es null', async () => {
  const f = fake(); const inj = mk(f); await inj.init()
  f.koffi.load = () => { throw new Error('sin advapi32') }
  const g = fake(); const inj2 = mk(g); await inj2.init()
  g.state.tiRet = 0 // GetTokenInformation falla: no se sabe, no se avisa
  g.state.fgElev = true
  assert.equal(inj2.blocked(), null)
  inj2.close()
  assert.equal(inj2.blocked(), null)
})
