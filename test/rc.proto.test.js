'use strict'
// Control remoto: el esquema de mensajes es ESTRICTO. Todo lo que no encaja exactamente se descarta y nunca lanza.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../src/core/rcproto')

const SID = 'a'.repeat(32)
const RID = 'b'.repeat(16)

test('mensajes válidos: se aceptan y se devuelve una copia limpia', () => {
  assert.deepEqual(P.cleanMsg({ k: 'req', rid: RID }), { k: 'req', rid: RID })
  assert.deepEqual(P.cleanMsg({ k: 'ok', rid: RID, sid: SID }), { k: 'ok', rid: RID, sid: SID })
  assert.deepEqual(P.cleanMsg({ k: 'no', rid: RID, why: 'denied' }), { k: 'no', rid: RID, why: 'denied' })
  assert.deepEqual(P.cleanMsg({ k: 'hb', sid: SID }), { k: 'hb', sid: SID })
  assert.deepEqual(P.cleanMsg({ k: 'end', sid: SID, why: 'stop' }), { k: 'end', sid: SID, why: 'stop' })
  const m = { k: 'in', sid: SID, seq: 7, evs: [{ e: 'm', x: 0.5, y: 0.25 }, { e: 'd', b: 0, x: 0, y: 1 }, { e: 'u', b: 2, x: 1, y: 0 }, { e: 'w', dx: 0, dy: -3 }, { e: 'k', c: 'KeyA', d: 1 }] }
  const c = P.cleanMsg(m)
  assert.deepEqual(c, m)
  assert.notEqual(c, m, 'es una copia, no el mismo objeto')
  assert.notEqual(c.evs[0], m.evs[0])
})

test('claves de más o de menos invalidan el mensaje', () => {
  assert.equal(P.cleanMsg({ k: 'req', rid: RID, extra: 1 }), null)
  assert.equal(P.cleanMsg({ k: 'req' }), null)
  assert.equal(P.cleanMsg({ k: 'hb', sid: SID, x: 1 }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x: 0, y: 0 }], z: 1 }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, evs: [{ e: 'm', x: 0, y: 0 }] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x: 0, y: 0, extra: true }] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x: 0 }] }), null)
})

test('identificadores: longitud, alfabeto y tipo exactos', () => {
  for (const bad of ['', 'a'.repeat(31), 'a'.repeat(33), 'A'.repeat(32), 'g'.repeat(32), null, 1, {}, [], 'a'.repeat(32) + '\n']) assert.equal(P.cleanMsg({ k: 'hb', sid: bad }), null, JSON.stringify(bad))
  for (const bad of ['', 'b'.repeat(15), 'b'.repeat(17), 'B'.repeat(16), null, 5]) assert.equal(P.cleanMsg({ k: 'req', rid: bad }), null)
  assert.equal(P.cleanMsg({ k: 'no', rid: RID, why: 'porque sí' }), null, 'motivo desconocido')
  assert.equal(P.cleanMsg({ k: 'end', sid: SID, why: 'cualquiera' }), null)
})

test('coordenadas: solo números finitos entre 0 y 1', () => {
  const ev = (x, y) => P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x, y }] })
  assert.ok(ev(0, 0) && ev(1, 1) && ev(0.123456, 0.9))
  for (const bad of [-0.0001, 1.0001, NaN, Infinity, -Infinity, '0.5', null, undefined, true, {}, [0.5], 1e9, -1e-9 - 1]) assert.equal(ev(bad, 0.5), null, String(bad))
  for (const bad of [-0.0001, 1.0001, NaN, Infinity, '0.5', null]) assert.equal(ev(0.5, bad), null, String(bad))
})

test('botones: solo 0, 1 y 2 (izquierdo, central, derecho); nada de atrás/adelante ni números raros', () => {
  const ev = (b) => P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'd', b, x: 0.5, y: 0.5 }] })
  for (const b of [0, 1, 2]) assert.ok(ev(b))
  for (const bad of [3, 4, -1, 0.5, NaN, '0', null, 1e9, Infinity]) assert.equal(ev(bad), null, String(bad))
})

test('rueda: enteros de -10 a 10 y no los dos a cero', () => {
  const ev = (dx, dy) => P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'w', dx, dy }] })
  assert.ok(ev(0, 1) && ev(-10, 10) && ev(3, 0))
  for (const [dx, dy] of [[0, 0], [11, 0], [0, -11], [0.5, 1], [NaN, 1], ['1', 1], [1, null], [Infinity, 0]]) assert.equal(ev(dx, dy), null, `${dx},${dy}`)
})

test('teclas: solo las de la lista; ni números, ni Meta, ni multimedia, ni nombres del prototipo', () => {
  const ev = (c, d = 1) => P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'k', c, d }] })
  for (const c of ['KeyA', 'Digit0', 'Enter', 'Escape', 'ArrowLeft', 'F12', 'ControlLeft', 'AltRight', 'Space', 'NumpadEnter', 'IntlBackslash']) assert.ok(ev(c), c)
  for (const c of ['MetaLeft', 'MetaRight', 'OSLeft', 'PrintScreen', 'Pause', 'CapsLock', 'NumLock', 'ScrollLock', 'ContextMenu', 'AudioVolumeUp', 'MediaPlayPause', 'Power', 'Sleep', 'WakeUp', 'BrowserBack', 'LaunchApp1', 'F13', 'F24', 'Unidentified', '', 'keya', 'KeyA ', 'KeyAA',
    '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'prototype', 38, 30, null, undefined, {}, ['KeyA'], 'K'.repeat(2000)]) assert.equal(ev(c), null, String(c))
  assert.equal(ev('KeyA', 2), null)
  assert.equal(ev('KeyA', true), null)
  assert.equal(ev('KeyA', '1'), null)
})

test('un evento malo invalida TODO el mensaje (no se aplican «los buenos»)', () => {
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x: 0.1, y: 0.1 }, { e: 'k', c: 'MetaLeft', d: 1 }, { e: 'm', x: 0.2, y: 0.2 }] }), null)
})

test('límites de tamaño y de cantidad', () => {
  const one = { e: 'm', x: 0.5, y: 0.5 }
  assert.ok(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: Array(P.MAX_EVS).fill(one) }))
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: Array(P.MAX_EVS + 1).fill(one) }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: 'x' }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: { length: 3 } }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: -1, evs: [one] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 2 ** 31 + 1, evs: [one] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1.5, evs: [one] }), null)
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: '1', evs: [one] }), null)
  // más de 2 KiB en total, aunque cada pieza sea válida
  const big = Array(P.MAX_EVS).fill({ e: 'd', b: 0, x: 0.123456789012345, y: 0.123456789012345 })
  assert.ok(JSON.stringify({ k: 'in', sid: SID, seq: 1, evs: big }).length < P.MAX_BYTES, 'el caso normal más grande cabe')
})

test('lo que no es un objeto, o no es de los nuestros, se descarta sin lanzar', () => {
  for (const bad of [null, undefined, 0, 1, 'req', true, [], [1, 2], () => {}, Symbol('x'), 10n, { k: 5 }, { k: 'zzz' }, { k: '__proto__' }, { k: 'constructor' }, {}]) {
    assert.doesNotThrow(() => P.cleanMsg(bad))
    assert.equal(P.cleanMsg(bad), null)
  }
  // JSON.stringify lanzaría con un ciclo o un BigInt: no debe escaparse
  const cyc = { k: 'hb', sid: SID }; cyc.self = cyc
  assert.equal(P.cleanMsg(cyc), null)
  assert.equal(P.cleanMsg({ k: 'hb', sid: SID, n: 1n }), null)
  // un objeto con getters que lanzan
  const evil = { get k() { throw new Error('boom') } }
  assert.equal(P.cleanMsg(evil), null)
})

test('JSON hostil con __proto__ y similares no contamina nada', () => {
  const raw = '{"k":"in","sid":"' + SID + '","seq":1,"evs":[{"e":"m","x":0.5,"y":0.5,"__proto__":{"polluted":true}}]}'
  assert.equal(P.cleanMsg(JSON.parse(raw)), null)
  assert.equal({}.polluted, undefined)
  const raw2 = '{"__proto__":{"polluted":true},"k":"hb","sid":"' + SID + '"}'
  assert.equal(P.cleanMsg(JSON.parse(raw2)), null)
  assert.equal({}.polluted, undefined)
  const raw3 = '{"k":"in","sid":"' + SID + '","seq":1,"evs":[{"e":"k","c":"__proto__","d":1}]}'
  assert.equal(P.cleanMsg(JSON.parse(raw3)), null)
})

test('la tabla de teclas es coherente: sin repetidos, rangos válidos y nada peligroso', () => {
  const evdev = new Set(); const names = new Set()
  for (const [code, ev, sc, ext = 0] of P.KEY_LIST) {
    assert.ok(!names.has(code), 'nombre repetido ' + code); names.add(code)
    const key = `${ev}`
    assert.ok(!evdev.has(key), 'evdev repetido ' + code); evdev.add(key)
    assert.ok(Number.isInteger(ev) && ev >= 1 && ev <= 111, code + ' evdev')
    assert.ok(Number.isInteger(sc) && sc >= 1 && sc <= 0x58, code + ' sc')
    assert.ok(ext === 0 || ext === 1)
    // el código de X11 (evdev + 8) cabe en 8..255
    assert.ok(ev + 8 >= 9 && ev + 8 <= 255)
  }
  // Los códigos de Linux de las teclas de energía, suspensión, volumen, Meta, PrintScreen… NO están
  const forbidden = [116, 142, 143, 113, 114, 115, 125, 126, 99, 119, 69, 70, 58, 127, 164, 165, 166, 172]
  for (const f of forbidden) assert.ok(!evdev.has(String(f)), 'no debe estar el evdev ' + f)
  // la tabla está congelada y sin prototipo
  assert.throws(() => { 'use strict'; P.KEYS.KeyA = {} }, TypeError)
  assert.throws(() => { 'use strict'; P.KEYS.KeyA.evdev = 1 }, TypeError)
  assert.equal(Object.getPrototypeOf(P.KEYS), null)
})

test('los valores conocidos de la tabla son los de verdad (X11 = evdev + 8)', () => {
  assert.equal(P.KEYS.KeyA.evdev + 8, 38)
  assert.equal(P.KEYS.Enter.evdev + 8, 36)
  assert.equal(P.KEYS.Escape.evdev + 8, 9)
  assert.equal(P.KEYS.Space.evdev + 8, 65)
  assert.equal(P.KEYS.ArrowUp.evdev + 8, 111)
  assert.equal(P.KEYS.F11.evdev + 8, 95)
  assert.equal(P.KEYS.ControlLeft.evdev + 8, 37)
  assert.deepEqual({ ...P.KEYS.ArrowLeft }, { evdev: 105, sc: 0x4b, ext: 1 })
  assert.deepEqual({ ...P.KEYS.NumpadEnter }, { evdev: 96, sc: 0x1c, ext: 1 })
  assert.deepEqual({ ...P.KEYS.KeyQ }, { evdev: 16, sc: 0x10, ext: 0 })
})

test('combinaciones prohibidas: Ctrl+Alt+F1…F12, Retroceso y Supr', () => {
  assert.equal(P.forbiddenChord('F1', ['ControlLeft', 'AltLeft']), true)
  assert.equal(P.forbiddenChord('F12', ['ControlRight', 'AltRight']), true)
  assert.equal(P.forbiddenChord('Delete', ['ControlLeft', 'AltRight']), true)
  assert.equal(P.forbiddenChord('Backspace', new Set(['ControlLeft', 'AltLeft', 'KeyA'])), true)
  assert.equal(P.forbiddenChord('F1', ['ControlLeft']), false, 'solo Ctrl: vale')
  assert.equal(P.forbiddenChord('F4', ['AltLeft']), false, 'Alt+F4 vale')
  assert.equal(P.forbiddenChord('KeyA', ['ControlLeft', 'AltLeft']), false)
  assert.equal(P.forbiddenChord('Delete', []), false)
})

test('cubo de fichas: ritmo y relleno', () => {
  const b = new P.Bucket(10, 5, 0)
  for (let i = 0; i < 5; i++) assert.ok(b.take(1, 0))
  assert.ok(!b.take(1, 0), 'vacío')
  assert.ok(!b.take(1, 50), '0,5 fichas: aún no')
  assert.ok(b.take(1, 100), 'una ficha tras 100 ms a 10/s')
  assert.ok(b.take(5, 1_000_000) && !b.take(1, 1_000_000), 'nunca pasa del tope')
  assert.ok(!b.take(1, 0), 'un reloj que retrocede no regala fichas')
})

test('sidEquals: tiempo constante y tolerante a tipos raros', () => {
  assert.equal(P.sidEquals(SID, SID), true)
  assert.equal(P.sidEquals(SID, 'a'.repeat(31) + 'b'), false)
  assert.equal(P.sidEquals(SID, 'a'.repeat(31)), false)
  for (const x of [null, undefined, 1, {}, []]) assert.equal(P.sidEquals(SID, x), false)
  assert.equal(P.newSid().length, 32)
  assert.match(P.newSid(), /^[0-9a-f]{32}$/)
  assert.notEqual(P.newSid(), P.newSid())
  assert.match(P.newRid(), /^[0-9a-f]{16}$/)
})

test('safeLabel: sin saltos, controles ni marcas de dirección, y corto', () => {
  assert.equal(P.safeLabel('Ana'), 'Ana')
  assert.equal(P.safeLabel('Ana\nPermitir siempre'), 'Ana Permitir siempre')
  assert.equal(P.safeLabel('a‮b⁦c‏d'), 'a b c d')
  assert.equal(P.safeLabel('x'.repeat(100)).length, 32)
  assert.equal(P.safeLabel(''), 'Alguien')
  assert.equal(P.safeLabel(null), 'Alguien')
  assert.equal(P.safeLabel('\u0000\u0007\u001b[31m'), '[31m')
  assert.equal(P.safeLabel('   '), 'Alguien')
})

test('fuzz: 20 000 mensajes al azar, ninguno lanza y solo pasan los que cumplen el esquema', () => {
  let seed = 1234567
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const junk = () => pick([null, undefined, 0, 1, -1, 0.5, 1.5, NaN, Infinity, '', 'a', SID, RID, 'KeyA', 'MetaLeft', [], {}, [1], { e: 'm' }, true, false, 1e300, -1e300, '__proto__'])
  const gen = (depth = 0) => {
    const o = {}
    const n = Math.floor(rnd() * 6)
    for (let i = 0; i < n; i++) o[pick(['k', 'sid', 'rid', 'seq', 'evs', 'e', 'x', 'y', 'b', 'c', 'd', 'dx', 'dy', 'why', 'z'])] = depth < 3 && rnd() < 0.3 ? (rnd() < 0.5 ? [gen(depth + 1), gen(depth + 1)] : gen(depth + 1)) : junk()
    if (rnd() < 0.5) o.k = pick(['req', 'ok', 'no', 'hb', 'end', 'in', 'x'])
    return o
  }
  let accepted = 0
  for (let i = 0; i < 20000; i++) {
    const m = gen()
    let r
    assert.doesNotThrow(() => { r = P.cleanMsg(m) })
    if (r) {
      accepted++
      // lo aceptado vuelve a pasar por el filtro sin cambios (idempotente) y solo tiene claves del esquema
      assert.deepEqual(P.cleanMsg(r), r)
      for (const e of r.evs || []) assert.ok(['m', 'd', 'u', 'w', 'k'].includes(e.e))
    }
  }
  assert.ok(accepted < 2000, 'casi nada de lo aleatorio es válido (' + accepted + ')')
})

test('«ok» con portapapeles, avisos de bloqueo y mensajes de portapapeles: válidos solo con su forma exacta', () => {
  assert.deepEqual(P.cleanMsg({ k: 'ok', rid: RID, sid: SID, clip: true }), { k: 'ok', rid: RID, sid: SID, clip: true })
  for (const bad of [false, 1, 'true', null]) assert.equal(P.cleanMsg({ k: 'ok', rid: RID, sid: SID, clip: bad }), null)
  assert.equal(P.cleanMsg({ k: 'ok', rid: RID, sid: SID, clip: true, x: 1 }), null)
  assert.deepEqual(P.cleanMsg({ k: 'note', sid: SID, code: 'blocked' }), { k: 'note', sid: SID, code: 'blocked' })
  assert.deepEqual(P.cleanMsg({ k: 'note', sid: SID, code: 'clear' }), { k: 'note', sid: SID, code: 'clear' })
  for (const bad of [{ code: 'otro' }, { code: 1 }, { code: 'blocked', x: 1 }, { sid: 'zz', code: 'blocked' }]) assert.equal(P.cleanMsg({ k: 'note', sid: SID, ...bad }), null)
  assert.deepEqual(P.cleanMsg({ k: 'cs', sid: SID, text: 'hola\nqué tal' }), { k: 'cs', sid: SID, text: 'hola\nqué tal' })
  assert.deepEqual(P.cleanMsg({ k: 'cr', sid: SID, text: 'x' }), { k: 'cr', sid: SID, text: 'x' })
  assert.deepEqual(P.cleanMsg({ k: 'cg', sid: SID }), { k: 'cg', sid: SID })
  assert.equal(P.cleanMsg({ k: 'cg', sid: SID, text: 'x' }), null)
  for (const k of ['cs', 'cr']) {
    assert.ok(P.cleanMsg({ k, sid: SID, text: 'a'.repeat(P.MAX_CLIP_CHARS) }), 'en el tope entra')
    assert.equal(P.cleanMsg({ k, sid: SID, text: 'a'.repeat(P.MAX_CLIP_CHARS + 1) }), null, 'pasado el tope no')
    for (const bad of ['', 5, null, ['a'], { a: 1 }, 'a\ud800b']) assert.equal(P.cleanMsg({ k, sid: SID, text: bad }), null)
    assert.equal(P.cleanMsg({ k, sid: SID, text: 'hola', extra: 1 }), null)
    assert.equal(P.cleanMsg({ k, sid: 'zz', text: 'hola' }), null)
    // el peor caso (todo caracteres de control escritos como \\uXXXX) sigue cabiendo en el tope del mensaje
    assert.ok(P.cleanMsg({ k, sid: SID, text: '\u0001'.repeat(P.MAX_CLIP_CHARS) }))
  }
  // los mensajes que no son de portapapeles siguen limitados a 2 KiB
  assert.equal(P.cleanMsg({ k: 'in', sid: SID, seq: 1, evs: [{ e: 'm', x: 0.5, y: 0.5 }], pad: 'x'.repeat(3000) }), null)
})
