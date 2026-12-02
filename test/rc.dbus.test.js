'use strict'
// Control remoto en Wayland — el cliente D-Bus propio (src/main/inject/dbus.js). Se comprueba contra una implementación INDEPENDIENTE
// (`dbus-next`, solo de desarrollo) y contra un `dbus-daemon` de verdad: lo que escribe uno lo entiende el otro, byte por byte.
// Sin `dbus-daemon` (Windows, por ejemplo) las pruebas con bus real se omiten; las de formato no lo necesitan.
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('child_process')
const net = require('net')
const D = require('../src/main/inject/dbus')

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version'], { stdio: 'ignore' }).status === 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nx = require('dbus-next')
const { DBusBuffer } = { DBusBuffer: require('dbus-next/lib/dbus-buffer') }

// ───────────── Formato ─────────────
const body = (sig, vals) => { const w = new D.Writer(0); D.split(sig).forEach((t, i) => w.value(t, vals[i])); return w.bytes() }
const read = (sig, buf) => new D.Reader(buf, 0).values(sig)

test('ida y vuelta de todos los tipos que usa el portal', () => {
  const cases = [
    ['u', [4294967295]], ['i', [-2147483648]], ['b', [true]], ['b', [false]], ['d', [3.5]], ['s', ['hola ñandú ✓']], ['o', ['/org/freedesktop/portal/desktop']], ['y', [255]],
    ['(ii)', [[-5, 7]]], ['ai', [[1, -2, 3]]], ['as', [['a', 'bb', '']]], ['ay', [[1, 2, 3]]],
    ['a{sv}', [{ a: { sig: 'u', value: 3 }, b: { sig: 's', value: 'x' }, c: { sig: 'b', value: true } }]],
    ['a(ua{sv})', [[[7, { size: { sig: '(ii)', value: [1920, 1080] }, position: { sig: '(ii)', value: [0, 0] } }], [9, {}]]]],
    ['v', [{ sig: 'a{sv}', value: { k: { sig: 'v', value: { sig: 'i', value: 1 } } } }]],
    ['sus', ['x', 1, 'y']], ['oa{sv}udd', ['/a/b', { t: { sig: 'u', value: 1 } }, 5, 12.5, 0.25]], ['x', [-9007199254740993n]], ['t', [18446744073709551615n]], ['aa{sv}', [[{}, { x: { sig: 'y', value: 1 } }]]]
  ]
  for (const [sig, vals] of cases) {
    const bytes = body(sig, vals)
    assert.deepEqual(read(sig, bytes), vals.map((v) => normalize(v)), sig)
  }
})
// a{sv} se lee como objeto: los datos de entrada se normalizan igual para comparar
function normalize(v) {
  if (Array.isArray(v)) return v.map(normalize)
  if (v && typeof v === 'object' && 'sig' in v) return { sig: v.sig, value: normalize(v.value) }
  if (v && typeof v === 'object') { const o = Object.create(null); for (const [k, x] of Object.entries(v)) o[k] = normalize(x); return o }
  return v
}

test('dbus-next (otra implementación) lee exactamente lo que escribimos', () => {
  // dbus-next entrega las variantes como [[árbol de tipo], [valor]] y los diccionarios como lista de pares
  const variant = (x) => ({ sig: x[0][0].type, value: x[1][0] })
  const dict = (pairs) => Object.fromEntries(pairs.map(([k, v]) => [k, variant(v)]))
  const conv = (t, x) => (t === 'a{sv}' ? dict(x) : t === 'a(ua{sv})' ? x.map(([n, d]) => [n, dict(d)]) : x)
  const cases = [
    ['u', [123]], ['s', ['abc ñ']], ['(ii)', [[1, -2]]], ['ai', [[1, 2, 3, 4, 5]]], ['d', [12.5]], ['b', [true]],
    ['oa{sv}iu', ['/org/x', { a: { sig: 'u', value: 1 }, b: { sig: 's', value: 'z' } }, 272, 1]],
    ['oa{sv}udd', ['/org/x', {}, 57, 100.5, 200.25]],
    ['a{sv}', [{ types: { sig: 'u', value: 3 }, multiple: { sig: 'b', value: false }, handle_token: { sig: 's', value: 'hc123' } }]],
    ['a(ua{sv})', [[[42, { source_type: { sig: 'u', value: 1 }, id: { sig: 's', value: 'x' } }], [43, {}]]]]
  ]
  for (const [sig, vals] of cases) {
    const ours = body(sig, vals)
    const theirs = new DBusBuffer(Buffer.from(ours), 0, require('dbus-next/lib/constants').endianness.le).read(sig)
    const types = D.split(sig)
    assert.deepEqual(theirs.map((x, i) => conv(types[i], x)), vals, sig)
  }
})

test('mensajes completos: se escriben y se leen sin perder nada', () => {
  const m = D.buildMessage({ type: 1, serial: 7, path: '/org/freedesktop/portal/desktop', iface: 'org.freedesktop.portal.RemoteDesktop', member: 'NotifyPointerMotionAbsolute', dest: 'org.freedesktop.portal.Desktop', signature: 'oa{sv}udd', body: ['/org/freedesktop/portal/desktop/session/1_2/hc', {}, 55, 12.5, 99.25] })
  assert.equal(m.length % 8, 0, 'la cabecera termina alineada a 8 y el cuerpo es lo último')
  const p = D.parseMessage(m)
  assert.deepEqual([p.type, p.serial, p.path, p.iface, p.member, p.dest, p.signature], [1, 7, '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.RemoteDesktop', 'NotifyPointerMotionAbsolute', 'org.freedesktop.portal.Desktop', 'oa{sv}udd'])
  assert.deepEqual(p.body.slice(2), [55, 12.5, 99.25])
  // sin cuerpo
  const e = D.parseMessage(D.buildMessage({ type: 1, serial: 1, path: '/', iface: 'a.b', member: 'M', dest: 'x.y' }))
  assert.deepEqual(e.body, [])
})

test('los valores no válidos se rechazan al escribir', () => {
  for (const [sig, v] of [['s', 'con\0nulo'], ['u', undefined], ['(ii)', [1]], ['a{sv}', 5], ['v', { value: 1 }], ['v', { sig: 'uu', value: 1 }], ['o', 5], ['b', 'x']]) {
    if (sig === 'u' || sig === 'b') continue // los números y booleanos se fuerzan
    assert.throws(() => body(sig, [v]), undefined, sig)
  }
  assert.throws(() => D.split('(a'), /sin cerrar|incompleta/)
  assert.throws(() => D.split('{sv}x}'), undefined)
  assert.throws(() => D.split('z'), /no admitido/)
  assert.throws(() => D.split('()'), /vacía/)
  assert.throws(() => D.split('a'.repeat(40) + 'i'), /profunda/)
})

test('entradas hostiles al leer: se rechazan sin colgarse ni gastar memoria', () => {
  const bad = [
    Buffer.alloc(0), Buffer.alloc(15), Buffer.from('B'.repeat(40)), // orden de bytes distinto
    (() => { const b = D.buildMessage({ type: 2, serial: 1, replySerial: 1, signature: 's', body: ['x'] }); b[3] = 2; return b })(), // versión
    (() => { const b = D.buildMessage({ type: 2, serial: 1, replySerial: 1, signature: 's', body: ['x'] }); return b.subarray(0, b.length - 1) })(),
    (() => { const b = D.buildMessage({ type: 2, serial: 1, replySerial: 1, signature: 's', body: ['x'] }); return Buffer.concat([b, Buffer.from([0])]) })(),
    (() => { const b = D.buildMessage({ type: 2, serial: 1, replySerial: 1, signature: 'ai', body: [[1, 2]] }); b.writeUInt32LE(0xfffffff0, b.length - 12); return b })() // longitud de lista enorme
  ]
  for (const b of bad) assert.throws(() => D.parseMessage(b), undefined, b.toString('hex').slice(0, 30))
  let seed = 99
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed }
  const base = D.buildMessage({ type: 4, serial: 5, path: '/a', iface: 'a.B', member: 'S', signature: 'a{sv}', body: [{ k: { sig: 'u', value: 1 }, j: { sig: 's', value: 'zz' } }] })
  const t0 = Date.now()
  for (let i = 0; i < 20000; i++) {
    const b = Buffer.from(base)
    for (let k = 0; k < 1 + (rnd() % 4); k++) b[rnd() % b.length] = rnd() & 0xff
    try { D.parseMessage(b) } catch { /* rechazado: bien */ }
  }
  assert.ok(Date.now() - t0 < 5000, '20 000 mensajes corrompidos, rápido')
})

test('direcciones del bus: unix:path, unix:abstract, varias y con escapes', () => {
  assert.deepEqual(D.socketPaths('unix:path=/run/user/1000/bus'), ['/run/user/1000/bus'])
  assert.deepEqual(D.socketPaths('unix:path=/run/user/1000/bus,guid=abc'), ['/run/user/1000/bus'])
  assert.deepEqual(D.socketPaths('unix:abstract=/tmp/dbus-XYZ,guid=1'), ['\0/tmp/dbus-XYZ'])
  assert.deepEqual(D.socketPaths('tcp:host=x,port=1;unix:path=/a%20b'), ['/a b'], 'solo sockets de Unix, nunca red')
  assert.deepEqual(D.socketPaths(''), []); assert.deepEqual(D.socketPaths(undefined), []); assert.deepEqual(D.socketPaths('tcp:host=1.2.3.4,port=5'), [])
})

// ───────────── Con un bus de verdad ─────────────
let daemon = null; let address = null
test.before(async () => {
  if (!hasDaemon) return
  daemon = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { stdio: ['ignore', 'pipe', 'inherit'] })
  address = await new Promise((resolve, reject) => {
    let s = ''
    daemon.stdout.on('data', (c) => { s += c; const nl = s.indexOf('\n'); if (nl >= 0) resolve(s.slice(0, nl).trim()) })
    daemon.once('error', reject)
    setTimeout(() => reject(new Error('dbus-daemon no arrancó')), 8000)
  })
})
test.after(() => { daemon?.kill() })
const real = { skip: !hasDaemon && 'sin dbus-daemon' }

test('conectar, saludar y llamar a métodos del propio bus', real, async () => {
  const bus = await D.DBus.connect({ address })
  try {
    assert.match(bus.name, /^:1\.\d+$/)
    const r = await bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'ListNames' })
    assert.equal(r.signature, 'as'); assert.ok(r.body[0].includes('org.freedesktop.DBus') && r.body[0].includes(bus.name))
    await assert.rejects(() => bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'NoExiste' }), (e) => e.name === 'DBusError' && /UnknownMethod/.test(e.dbusName))
    await assert.rejects(() => bus.call({ destination: 'no.existe.Servicio', path: '/x', iface: 'a.b', member: 'M' }), (e) => /ServiceUnknown|NameHasNoOwner/.test(e.dbusName))
  } finally { bus.close() }
})

test('contra un servicio hecho con dbus-next: tipos complejos en los dos sentidos y señales', real, async () => {
  const svc = nx.sessionBus({ busAddress: address })
  class Echo extends nx.interface.Interface {
    Echo(dict) { return dict }
    Sum(a, b) { return a + b }
    Fail() { throw new nx.DBusError('org.example.Boom', 'a propósito') }
    Fire() { this.Hello('señal', 7) }
    Hello(a, b) { return [a, b] }
  }
  Echo.configureMembers({ methods: { Echo: { inSignature: 'a{sv}', outSignature: 'a{sv}' }, Sum: { inSignature: 'dd', outSignature: 'd' }, Fail: {}, Fire: {} }, signals: { Hello: { signature: 'su' } } })
  const echo = new Echo('org.example.Echo')
  svc.export('/org/example/Echo', echo)
  await svc.requestName('org.example.Svc', 0)
  const bus = await D.DBus.connect({ address })
  try {
    const dict = { a: D.V('u', 5), b: D.V('s', 'ñ✓'), c: D.V('a(ii)', [[1, 2], [3, 4]]), d: D.V('b', true), e: D.V('v', D.V('d', 2.5)) }
    const r = await bus.call({ destination: 'org.example.Svc', path: '/org/example/Echo', iface: 'org.example.Echo', member: 'Echo', signature: 'a{sv}', body: [dict] })
    assert.deepEqual(Object.keys(r.body[0]).sort(), ['a', 'b', 'c', 'd', 'e'])
    assert.deepEqual(r.body[0].a, { sig: 'u', value: 5 }); assert.deepEqual(r.body[0].b, { sig: 's', value: 'ñ✓' })
    assert.deepEqual(r.body[0].c.value, [[1, 2], [3, 4]]); assert.equal(r.body[0].d.value, true)
    assert.equal((await bus.call({ destination: 'org.example.Svc', path: '/org/example/Echo', iface: 'org.example.Echo', member: 'Sum', signature: 'dd', body: [1.5, 2.25] })).body[0], 3.75)
    await assert.rejects(() => bus.call({ destination: 'org.example.Svc', path: '/org/example/Echo', iface: 'org.example.Echo', member: 'Fail' }), (e) => e.dbusName === 'org.example.Boom' && /a propósito/.test(e.message))
    // señales: hay que pedirlas con AddMatch
    const got = []
    bus.onSignal((m) => { if (m.member === 'Hello') got.push(m.body) })
    await bus.addMatch("type='signal',interface='org.example.Echo'")
    await bus.call({ destination: 'org.example.Svc', path: '/org/example/Echo', iface: 'org.example.Echo', member: 'Fire' })
    for (let i = 0; i < 50 && !got.length; i++) await sleep(20)
    assert.deepEqual(got, [['señal', 7]])
    // las llamadas se contestan en paralelo y en cualquier orden
    const rs = await Promise.all([1, 2, 3, 4, 5].map((n) => bus.call({ destination: 'org.example.Svc', path: '/org/example/Echo', iface: 'org.example.Echo', member: 'Sum', signature: 'dd', body: [n, n] })))
    assert.deepEqual(rs.map((x) => x.body[0]), [2, 4, 6, 8, 10])
  } finally { bus.close(); svc.disconnect() }
})

test('una llamada sin respuesta caduca y una conexión caída rechaza todo lo pendiente', real, async () => {
  const svc = nx.sessionBus({ busAddress: address })
  let release; const gate = new Promise((r) => { release = r })
  class Slow extends nx.interface.Interface { async Wait() { await gate } }
  Slow.configureMembers({ methods: { Wait: {} } })
  svc.export('/org/example/Slow', new Slow('org.example.Slow'))
  await svc.requestName('org.example.Slow', 0)
  const bus = await D.DBus.connect({ address })
  try {
    const t = Date.now()
    await assert.rejects(() => bus.call({ destination: 'org.example.Slow', path: '/org/example/Slow', iface: 'org.example.Slow', member: 'Wait', timeoutMs: 200 }), /no contestó/)
    assert.ok(Date.now() - t < 1500)
    const p = bus.call({ destination: 'org.example.Slow', path: '/org/example/Slow', iface: 'org.example.Slow', member: 'Wait', timeoutMs: 5000 })
    bus.sock.destroy()
    await assert.rejects(() => p)
    await assert.rejects(() => bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'ListNames' }))
    assert.equal(bus.closed, true)
  } finally { release(); await sleep(100); bus.close(); svc.disconnect() }
})

test('si nos llaman a nosotros se contesta «no existe» (nadie se queda esperando)', real, async () => {
  const bus = await D.DBus.connect({ address })
  const other = nx.sessionBus({ busAddress: address })
  try {
    const obj = await other.getProxyObject(bus.name, '/x').catch(() => null)
    void obj
    const msg = new nx.Message({ type: nx.MessageType.METHOD_CALL, destination: bus.name, path: '/x', interface: 'a.B', member: 'Ping' })
    await assert.rejects(() => other.call(msg), (e) => /UnknownMethod/.test(e.type || e.message))
  } finally { bus.close(); other.disconnect() }
})

// ───────────── Servidores que se portan mal ─────────────


test('autenticación rechazada, servidor mudo, basura o mensaje enorme: falla limpio y rápido', { skip: process.platform === 'win32' && 'el bus de sesión por socket de Unix solo existe en Linux' }, async () => {
  // (se usa un socket de Unix en un directorio temporal)
  const fs = require('fs'); const os = require('os'); const path = require('path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-dbus-'))
  const serve = (name, handler) => new Promise((resolve) => { const p = path.join(dir, name); const s = net.createServer(handler); s.listen(p, () => resolve({ s, addr: 'unix:path=' + p })) })
  const cases = {
    rechaza: (c) => c.once('data', () => c.write('REJECTED EXTERNAL\r\n')),
    mudo: () => {},
    basura: (c) => c.once('data', () => c.write('OK 1234\r\n' + 'x'.repeat(100))),
    enorme: (c) => { let n = 0; c.on('data', (d) => { if (++n === 1) c.write('OK 1234\r\n'); else if (String(d).includes('BEGIN')) { const h = Buffer.alloc(16); h.write('l'); h[1] = 2; h[3] = 1; h.writeUInt32LE(0x7fffffff, 4); h.writeUInt32LE(1, 8); h.writeUInt32LE(0, 12); c.write(h) } }) },
    autenticaLargo: (c) => c.once('data', () => c.write('x'.repeat(9000)))
  }
  for (const [name, h] of Object.entries(cases)) {
    const { s, addr } = await serve(name, h)
    const t = Date.now()
    await assert.rejects(() => D.DBus.connect({ address: addr, timeoutMs: 600 }), undefined, name)
    assert.ok(Date.now() - t < 3000, name + ' rápido')
    s.close()
  }
  await assert.rejects(() => D.DBus.connect({ address: 'unix:path=' + path.join(dir, 'no-existe'), timeoutMs: 500 }))
  await assert.rejects(() => D.DBus.connect({ address: undefined }), /no hay bus/)
})
