'use strict'
// Compartir un puerto: el protocolo puro (portproto.js) y la trama binaria (frames.js).
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const P = require('../src/core/portproto')
const { encodePort, encodeJSON, encodeDatagram, Decoder } = require('../src/core/frames')

const id = () => crypto.randomBytes(16).toString('hex')

test('un mensaje válido de cada tipo se acepta y se devuelve copiado y limpio', () => {
  const sid = id()
  const ok = (d, want) => assert.deepEqual(P.cleanMsg(d), want ?? d)
  ok({ k: 'offer', id: sid, p: 'tcp', n: 'Minecraft', h: 25565 })
  ok({ k: 'offer', id: sid, p: 'udp', n: 'Valheim', h: 2456 })
  ok({ k: 'revoke', id: sid })
  ok({ k: 'open', id: sid, c: 7 })
  ok({ k: 'ok', c: 1 })
  ok({ k: 'err', c: 2, w: 'refused' })
  ok({ k: 'hclose', c: 3 })
  ok({ k: 'cclose', c: 0x7fffffff })
  ok({ k: 'hack', c: 5, n: 16384 })
  ok({ k: 'cack', c: 5, n: 1 })
  const src = { k: 'ok', c: 9 }
  assert.notEqual(P.cleanMsg(src), src, 'se devuelve una copia')
})

test('lo que no encaja EXACTAMENTE se descarta: claves de más o de menos, tipos raros, rangos', () => {
  const sid = id()
  const bad = [
    null, undefined, 5, 'x', [], {}, { k: 5 }, { k: 'zzz' }, { k: 'ok' }, { k: 'ok', c: 0 }, { k: 'ok', c: -1 }, { k: 'ok', c: 1.5 }, { k: 'ok', c: '1' },
    { k: 'ok', c: 2 ** 31 }, { k: 'ok', c: Infinity }, { k: 'ok', c: NaN }, { k: 'ok', c: 1, extra: 1 },
    { k: 'err', c: 1, w: 'nope' }, { k: 'err', c: 1 }, { k: 'err', c: 1, w: 'denied', x: 1 },
    { k: 'open', id: 'zz', c: 1 }, { k: 'open', id: sid.toUpperCase(), c: 1 }, { k: 'open', id: sid + '0', c: 1 }, { k: 'open', id: sid, c: 0 }, { k: 'open', id: sid },
    { k: 'revoke', id: 5 }, { k: 'revoke' }, { k: 'revoke', id: sid, x: 1 },
    { k: 'offer', id: sid, p: 'sctp', n: 'x', h: 1 }, { k: 'offer', id: sid, p: 'tcp', n: 'x', h: 0 }, { k: 'offer', id: sid, p: 'tcp', n: 'x', h: 65536 },
    { k: 'offer', id: sid, p: 'tcp', n: 'x', h: 1.5 }, { k: 'offer', id: sid, p: 'tcp', n: 5, h: 1 }, { k: 'offer', id: sid, p: 'tcp', n: '', h: 1 },
    { k: 'offer', id: sid, p: 'tcp', n: '\u0000‮', h: 1 }, { k: 'offer', id: sid, p: 'tcp', n: 'x', h: 1, extra: 1 }, { k: 'offer', id: sid, p: 'tcp', n: 'x' },
    { k: 'hack', c: 1, n: 0 }, { k: 'hack', c: 1, n: -5 }, { k: 'hack', c: 1, n: 2 ** 31 + 1 }, { k: 'cack', c: 1 }, { k: 'cack', c: 1, n: 1.5 },
    { k: 'hclose', c: 1, extra: true }, { k: 'cclose' }
  ]
  for (const d of bad) assert.equal(P.cleanMsg(d), null, JSON.stringify(d))
})

test('prototipos y objetos hostiles no se cuelan (claves heredadas, __proto__, getters que lanzan, mensajes enormes)', () => {
  const sid = id()
  assert.equal(P.cleanMsg(JSON.parse('{"k":"ok","c":1,"__proto__":{"x":1}}')), null, '__proto__ como clave propia')
  assert.equal(P.cleanMsg(Object.create({ k: 'ok', c: 1 })), null, 'claves heredadas no cuentan')
  const trap = { k: 'ok' }
  Object.defineProperty(trap, 'c', { enumerable: true, get() { throw new Error('boom') } })
  assert.equal(P.cleanMsg(trap), null, 'un getter que lanza no tumba nada')
  assert.equal(P.cleanMsg({ k: 'offer', id: sid, p: 'tcp', n: 'x'.repeat(5000), h: 1 }), null, 'más de 512 bytes')
  const circ = { k: 'ok', c: 1 }; circ.self = circ
  assert.equal(P.cleanMsg(circ), null, 'referencia circular')
  assert.equal(P.cleanMsg({ k: 'ok', c: 1n }), null, 'BigInt')
})

test('el nombre de lo compartido llega limpio: sin controles, sin inversión de texto, sin saltos, corto', () => {
  const sid = id()
  const name = (n) => P.cleanMsg({ k: 'offer', id: sid, p: 'tcp', n, h: 1000 })?.n
  assert.equal(name('  Mi   servidor \n de\tjuego  '), 'Mi servidor de juego')
  assert.equal(name('‮evil‬'), 'evil', 'las marcas de dirección de texto se quitan')
  assert.equal(name('a\u0000b\u0007c'), 'a b c')
  assert.equal(name('ａｂｃ'), 'abc', 'NFKC')
  assert.equal(name('x'.repeat(100)).length, 40)
  assert.ok(name('x'.repeat(100)).endsWith('…'))
  assert.equal(P.cleanName(undefined), '')
  assert.equal(P.cleanName(123), '')
})

test('fuzz: ninguna entrada aleatoria lanza, y lo que sale siempre cumple el esquema', () => {
  const rnd = (n) => crypto.randomInt(n)
  const junk = () => {
    switch (rnd(9)) {
      case 0: return rnd(2 ** 31) - 2 ** 30
      case 1: return crypto.randomBytes(rnd(12)).toString('hex')
      case 2: return null
      case 3: return rnd(2) === 0
      case 4: return [rnd(5)]
      case 5: return { k: 'ok' }
      case 6: return NaN
      case 7: return 'tcp'
      default: return rnd(70000)
    }
  }
  const keys = ['k', 'id', 'c', 'n', 'p', 'h', 'w', 'x']
  const kinds = ['offer', 'revoke', 'open', 'ok', 'err', 'hclose', 'cclose', 'hack', 'cack', 'otro']
  let accepted = 0
  for (let i = 0; i < 20000; i++) {
    const o = {}
    for (let j = rnd(7); j > 0; j--) o[keys[rnd(keys.length)]] = junk()
    if (rnd(2)) o.k = kinds[rnd(kinds.length)]
    if (rnd(3) === 0) o.c = 1 + rnd(1000)
    if (rnd(4) === 0) o.id = id()
    const r = P.cleanMsg(o)
    if (r) {
      accepted++
      assert.ok(kinds.includes(r.k) && r.k !== 'otro')
      for (const k of ['c']) if (k in r) assert.ok(Number.isInteger(r.c) && r.c >= 1 && r.c <= 0x7fffffff)
      if ('id' in r) assert.match(r.id, /^[0-9a-f]{32}$/)
      if (r.k === 'offer') assert.ok(r.n.length >= 1 && r.n.length <= 40 && r.h >= 1 && r.h <= 65535)
    }
  }
  assert.ok(accepted > 0, 'el fuzz también produce mensajes válidos (si no, no prueba nada)')
})

test('puertos delicados: se avisa de los que dan control del equipo o suelen estar abiertos sin contraseña', () => {
  for (const p of [22, 23, 3389, 5900, 5905, 445, 139, 135, 2375, 2376, 6379, 27017, 5432, 3306, 11211, 9200, 5555, 5985, 21, 631]) assert.ok(P.sensitiveReason(p), 'puerto ' + p)
  for (const p of [80, 443, 1, 1023]) assert.ok(P.sensitiveReason(p), 'por debajo de 1024 es reservado: ' + p)
  for (const p of [25565, 2456, 7777, 8080, 3000, 34197, 1024, 65535, 27015]) assert.equal(P.sensitiveReason(p), null, 'puerto ' + p)
  assert.match(P.sensitiveReason(2375), /Docker/)
})

test('cubo de fichas: aguanta una ráfaga, se vacía y se rellena con el tiempo', () => {
  const b = new P.Bucket(5, 10, 0)
  let n = 0
  while (b.take(1, 0)) n++
  assert.equal(n, 10)
  assert.equal(b.take(1, 100), false)
  assert.equal(b.take(1, 250), true, '5 por segundo: a los 200 ms hay una ficha')
  assert.equal(b.take(1, 250), false)
  assert.equal(b.take(10, 10_000), true, 'nunca pasa de la ráfaga')
  assert.equal(b.take(1, 10_000), false)
  assert.equal(b.take(1, -50_000), false, 'el reloj hacia atrás no regala fichas')
})

test('los plazos de prueba solo se pueden ACORTAR, nunca alargar, y los topes de seguridad no se tocan', () => {
  const t = P.tighten(P.LIMITS, { CONNECT_MS: 100, OK_MS: 10 ** 9, UDP_IDLE_MS: -5, OFFER_GRACE_MS: 'x', WINDOW: 1, CHANS_TOTAL: 10 ** 6, MAX_SHARES: 99, UDP_PPS: 10 ** 9 })
  assert.equal(t.CONNECT_MS, 100)
  assert.equal(t.OK_MS, P.LIMITS.OK_MS, 'alargar no vale')
  assert.equal(t.UDP_IDLE_MS, P.LIMITS.UDP_IDLE_MS)
  assert.equal(t.OFFER_GRACE_MS, P.LIMITS.OFFER_GRACE_MS)
  for (const k of ['WINDOW', 'CHANS_TOTAL', 'MAX_SHARES', 'UDP_PPS', 'CREATE_BURST']) assert.equal(t[k], P.LIMITS[k], k + ' no se puede cambiar')
  assert.throws(() => { P.LIMITS.WINDOW = 1 }, TypeError, 'LIMITS está congelado') // 'use strict'
  assert.equal(P.tighten(P.LIMITS, null).WINDOW, P.LIMITS.WINDOW)
})

test('los identificadores de lo compartido son aleatorios de 128 bits', () => {
  const seen = new Set()
  for (let i = 0; i < 2000; i++) { const x = P.newShareId(); assert.match(x, P.SHARE_ID); seen.add(x) }
  assert.equal(seen.size, 2000)
})

// ───────────── trama binaria ─────────────
test('trama de tipo 4: ida y vuelta con los dos sentidos y todo tipo de tamaños, troceada de cualquier forma', () => {
  const got = []
  const mk = () => new Decoder(() => {}, () => {}, (e) => { throw e }, null, null, (fromClient, c, data) => got.push([fromClient, c, data]))
  const frames = [
    encodePort(true, 1, Buffer.from('hola')), encodePort(false, 0x7fffffff, Buffer.alloc(16384, 7)), encodePort(true, 2, Buffer.from([0])),
    encodePort(false, 300, crypto.randomBytes(5000))
  ]
  const whole = Buffer.concat(frames)
  for (const step of [1, 2, 3, 7, 100, 4096, whole.length]) { // el flujo llega partido por donde sea
    got.length = 0
    const d = mk()
    for (let i = 0; i < whole.length; i += step) d.push(whole.subarray(i, i + step))
    assert.equal(got.length, 4, 'paso ' + step)
    assert.deepEqual(got.map((g) => [g[0], g[1], g[2].length]), [[true, 1, 4], [false, 0x7fffffff, 16384], [true, 2, 1], [false, 300, 5000]])
    assert.equal(got[0][2].toString(), 'hola')
  }
})

test('trama de tipo 4 inválida: banderas desconocidas, sin datos o cortas se ignoran sin tumbar el flujo', () => {
  const got = []
  const errs = []
  const d = new Decoder((m) => got.push(['json', m]), () => {}, (e) => errs.push(e), (x) => got.push(['udp', x.length]), null, (a, b, c) => got.push(['port', a, b, c.length]))
  const raw = (body) => { const b = Buffer.allocUnsafe(5 + body.length); b.writeUInt32BE(body.length + 1, 0); b[4] = 4; body.copy(b, 5); return b }
  d.push(raw(Buffer.from([2, 0, 0, 0, 1, 65])))     // bandera 2: no existe
  d.push(raw(Buffer.from([0x81, 0, 0, 0, 1, 65])))  // bit alto
  d.push(raw(Buffer.from([1, 0, 0, 0, 1])))          // sin datos
  d.push(raw(Buffer.from([1, 0, 0])))                // cabecera cortada
  d.push(encodeJSON({ t: 'x' }))                     // el flujo sigue vivo
  d.push(encodeDatagram(Buffer.from('uu')))
  d.push(encodePort(false, 9, Buffer.from('ok')))
  assert.deepEqual(got, [['json', { t: 'x' }], ['udp', 2], ['port', false, 9, 2]])
  assert.equal(errs.length, 0)
  // sin manejador de puertos (versión anterior o nodo sin puertos): se descarta, no revienta
  const d2 = new Decoder(() => {}, () => {}, (e) => errs.push(e))
  d2.push(encodePort(true, 1, Buffer.from('x')))
  assert.equal(errs.length, 0)
})

test('un manejador de puertos que lanza se convierte en error de trama (no queda a medias el decodificador)', () => {
  let err = null
  const d = new Decoder(() => {}, () => {}, (e) => { err = e }, null, null, () => { throw new Error('boom') })
  d.push(encodePort(true, 1, Buffer.from('x')))
  assert.equal(err?.message, 'boom')
})
