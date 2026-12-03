'use strict'
// Descargas seguras (src/core/download.js) y Java (src/core/javart.js) SIN red: `request` se sustituye por un servidor de mentira.
// Lo que importa: sin huella no se descarga, una huella que no coincide se descarta (y no deja restos), y ni la dirección inicial ni
// los redireccionamientos pueden salir de la lista de servidores permitidos.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { download, fetchJson, hostAllowed, MAX_REDIRECTS } = require('../src/core/download')
const J = require('../src/core/javart')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-dl-'))
const sha = (algo, b) => crypto.createHash(algo).update(b).digest('hex')

/** Servidor de mentira: `routes[url] = {status, location, body}`; apunta cada petición en `seen`. */
function fakeNet(routes, seen = []) {
  return (u, _opts, cb) => {
    const req = new EventEmitter()
    req.destroy = (e) => { req.destroyed = true; if (e) setImmediate(() => req.emit('error', e)) }
    req.end = () => {
      const r = routes[u.toString()]
      seen.push(u.toString())
      setImmediate(() => {
        if (!r) return req.emit('error', Object.assign(new Error('sin ruta'), { code: 'ENOTFOUND' }))
        const res = r.cut
          ? new Readable({ read() { this.push(Buffer.from('empieza…')); setImmediate(() => this.destroy(new Error('aborted'))) } })
          : Readable.from([r.body ?? Buffer.alloc(0)])
        res.statusCode = r.status || 200
        res.headers = { ...(r.location ? { location: r.location } : {}), 'content-length': String((r.body || '').length) }
        cb(res)
      })
    }
    return req
  }
}
const ALLOW = ['good.example', '*.cdn.example']

test('hostAllowed: nombres exactos y comodín solo por detrás de un punto', () => {
  assert.equal(hostAllowed('good.example', ALLOW), true)
  assert.equal(hostAllowed('GOOD.example', ALLOW), true)
  assert.equal(hostAllowed('a.cdn.example', ALLOW), true)
  assert.equal(hostAllowed('cdn.example', ALLOW), false) // el comodín no vale para el dominio pelado
  assert.equal(hostAllowed('evilcdn.example', ALLOW), false)
  assert.equal(hostAllowed('good.example.evil.com', ALLOW), false)
  assert.equal(hostAllowed('', ALLOW), false)
  assert.equal(hostAllowed('x', []), false)
})

test('descarga: con huella correcta se guarda; el progreso llega y no quedan temporales', async () => {
  const dir = tmp(); const body = Buffer.from('servidor de juego '.repeat(500))
  const dest = path.join(dir, 'sub', 'server.jar')
  const prog = []
  const r = await download('https://good.example/s.jar', dest, { allowHost: ALLOW, sha1: sha('sha1', body), size: body.length, onProgress: (d, t) => prog.push([d, t]), request: fakeNet({ 'https://good.example/s.jar': { body } }) })
  assert.equal(r.bytes, body.length)
  assert.deepEqual(fs.readFileSync(dest), body)
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['server.jar'])
  assert.deepEqual(prog.at(-1), [body.length, body.length])
})

test('descarga: sha256 también vale, en mayúsculas', async () => {
  const dir = tmp(); const body = Buffer.from('x'.repeat(100))
  await download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha256: sha('sha256', body).toUpperCase(), request: fakeNet({ 'https://good.example/a': { body } }) })
  assert.ok(fs.existsSync(path.join(dir, 'a')))
})

test('descarga: huella que NO coincide → error, nada en el destino y ningún temporal', async () => {
  const dir = tmp(); const dest = path.join(dir, 'server.jar')
  await assert.rejects(download('https://good.example/s.jar', dest, { allowHost: ALLOW, sha1: sha('sha1', 'otra cosa'), request: fakeNet({ 'https://good.example/s.jar': { body: Buffer.from('manipulado') } }) }), (e) => e.code === 'hash')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('descarga: un archivo bueno no pisa a otro si el nuevo es malo', async () => {
  const dir = tmp(); const dest = path.join(dir, 'server.jar')
  fs.writeFileSync(dest, 'el de antes')
  await assert.rejects(download('https://good.example/s.jar', dest, { allowHost: ALLOW, sha1: sha('sha1', 'x'), request: fakeNet({ 'https://good.example/s.jar': { body: Buffer.from('y') } }) }))
  assert.equal(fs.readFileSync(dest, 'utf8'), 'el de antes')
})

test('descarga: sin huella (o con una que no es huella) no se descarga nada — falla cerrado', async () => {
  const dir = tmp(); const seen = []
  const request = fakeNet({ 'https://good.example/a': { body: Buffer.from('a') } }, seen)
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, request }), (e) => e.code === 'hash')
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: 'zz', request }), (e) => e.code === 'hash')
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: '', sha256: '', request }), (e) => e.code === 'hash')
  assert.equal(seen.length, 0, 'ni siquiera se abrió la conexión')
})

test('descarga: tamaño distinto del esperado se descarta aunque la huella coincida', async () => {
  const dir = tmp(); const body = Buffer.from('abc')
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', body), size: 999, request: fakeNet({ 'https://good.example/a': { body } }) }), (e) => e.code === 'size')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('descarga: tope de tamaño', async () => {
  const dir = tmp(); const body = Buffer.alloc(5000, 1)
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', body), maxBytes: 1000, request: fakeNet({ 'https://good.example/a': { body } }) }), (e) => e.code === 'size')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('solo HTTPS y solo servidores de la lista (en la dirección inicial)', async () => {
  const dir = tmp(); const seen = []
  const request = fakeNet({}, seen)
  const o = { allowHost: ALLOW, sha1: sha('sha1', 'x'), request }
  await assert.rejects(download('http://good.example/a', path.join(dir, 'a'), o), (e) => e.code === 'proto')
  await assert.rejects(download('https://evil.example/a', path.join(dir, 'a'), o), (e) => e.code === 'host')
  await assert.rejects(download('https://good.example.evil.com/a', path.join(dir, 'a'), o), (e) => e.code === 'host')
  await assert.rejects(download('ftp://good.example/a', path.join(dir, 'a'), o), (e) => e.code === 'proto')
  await assert.rejects(download('no es una url', path.join(dir, 'a'), o), (e) => e.code === 'url')
  assert.equal(seen.length, 0)
})

test('redireccionamientos: dentro de la lista se siguen; hacia fuera o a HTTP se rechazan', async () => {
  const body = Buffer.from('contenido')
  const okRoutes = { 'https://good.example/a': { status: 302, location: 'https://x.cdn.example/real' }, 'https://x.cdn.example/real': { body } }
  const dir = tmp()
  await download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', body), request: fakeNet(okRoutes) })
  assert.ok(fs.existsSync(path.join(dir, 'a')))

  const seen = []
  const toEvil = { 'https://good.example/a': { status: 302, location: 'https://evil.example/malware' }, 'https://evil.example/malware': { body } }
  await assert.rejects(download('https://good.example/a', path.join(dir, 'b'), { allowHost: ALLOW, sha1: sha('sha1', body), request: fakeNet(toEvil, seen) }), (e) => e.code === 'host')
  assert.deepEqual(seen, ['https://good.example/a'], 'no se llegó a pedir nada al sitio ajeno')

  const toHttp = { 'https://good.example/a': { status: 301, location: 'http://good.example/a' } }
  await assert.rejects(download('https://good.example/a', path.join(dir, 'c'), { allowHost: ALLOW, sha1: sha('sha1', body), request: fakeNet(toHttp) }), (e) => e.code === 'proto')
})

test('redireccionamientos: un bucle se corta', async () => {
  const dir = tmp()
  const loop = { 'https://good.example/a': { status: 302, location: 'https://good.example/a' } }
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', 'x'), request: fakeNet(loop) }), (e) => e.code === 'redirects')
  assert.equal(MAX_REDIRECTS, 5)
})

test('errores del servidor y de red se dicen con un código', async () => {
  const dir = tmp()
  const o = (routes) => ({ allowHost: ALLOW, sha1: sha('sha1', 'x'), request: fakeNet(routes) })
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), o({ 'https://good.example/a': { status: 404 } })), (e) => e.code === 'http')
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), o({})), (e) => e.code === 'net')
})

test('una descarga que se corta a medias se descarta aunque lo recibido fuera bueno hasta ahí', async () => {
  const dir = tmp()
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', 'empieza…'), request: fakeNet({ 'https://good.example/a': { cut: true } }) }), (e) => e.code === 'net')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('cancelar con una señal', async () => {
  const dir = tmp(); const ac = new AbortController(); ac.abort()
  await assert.rejects(download('https://good.example/a', path.join(dir, 'a'), { allowHost: ALLOW, sha1: sha('sha1', 'x'), signal: ac.signal, request: fakeNet({ 'https://good.example/a': { body: Buffer.from('x') } }) }), (e) => e.code === 'abort')
})

test('fetchJson: lee, respeta el tope y rechaza lo que no es JSON', async () => {
  const request = fakeNet({
    'https://good.example/ok': { body: Buffer.from('{"a":1}') },
    'https://good.example/big': { body: Buffer.alloc(5000, 32) },
    'https://good.example/bad': { body: Buffer.from('<html>') }
  })
  assert.deepEqual(await fetchJson('https://good.example/ok', { allowHost: ALLOW, request }), { a: 1 })
  await assert.rejects(fetchJson('https://good.example/big', { allowHost: ALLOW, maxBytes: 100, request }), (e) => e.code === 'size')
  await assert.rejects(fetchJson('https://good.example/bad', { allowHost: ALLOW, request }), (e) => e.code === 'json')
  await assert.rejects(fetchJson('https://evil.example/ok', { allowHost: ALLOW, request }), (e) => e.code === 'host')
})

// ───────────── Java ─────────────
test('parseJavaMajor: formatos viejos y nuevos', () => {
  assert.equal(J.parseJavaMajor('openjdk version "21.0.4" 2024-07-16'), 21)
  assert.equal(J.parseJavaMajor('java version "1.8.0_402"'), 8)
  assert.equal(J.parseJavaMajor('openjdk version "17" 2021-09-14'), 17)
  assert.equal(J.parseJavaMajor('openjdk version "27.0.1.1" 2026-10-20'), 27)
  assert.equal(J.parseJavaMajor('basura'), null)
  assert.equal(J.parseJavaMajor(undefined), null)
})

test('probeJava: pregunta con el mismo entorno con el que luego se lanza (el PATH decide qué es «java»)', async () => {
  let seen
  const run = (_f, _a, o, cb) => { seen = o; cb(null, '', 'openjdk version "21.0.1"') }
  assert.equal(await J.probeJava('java', { run, env: { PATH: '/solo/esto' } }), 21)
  assert.deepEqual(seen.env, { PATH: '/solo/esto' })
  assert.equal(await J.probeJava('java', { run: (_f, _a, _o, cb) => cb(new Error('ENOENT'), '', '') }), null)
  assert.equal(await J.probeJava('java', { run: () => { throw new Error('x') } }), null)
})

test('findJava: usa el primero que sirve (versión igual o mayor) y avisa de dónde salió', async () => {
  const dir = tmp()
  const mine = path.join(dir, 'jre-21', 'jdk-21', 'bin'); fs.mkdirSync(mine, { recursive: true }); fs.writeFileSync(path.join(mine, 'java'), '')
  const versions = { [path.join(mine, 'java')]: 21, '/jh/bin/java': 17, java: 11 }
  const probe = async (f) => versions[f] ?? null
  const env = { JAVA_HOME: '/jh' }
  let r = await J.findJava(21, { runtimesDir: dir, env, platform: 'linux', probe })
  assert.equal(r.source, 'pchat'); assert.equal(r.major, 21)
  r = await J.findJava(17, { runtimesDir: path.join(dir, 'nada'), env, platform: 'linux', probe })
  assert.equal(r.source, 'JAVA_HOME')
  r = await J.findJava(8, { runtimesDir: path.join(dir, 'nada'), env: {}, platform: 'linux', probe })
  assert.equal(r.source, 'PATH'); assert.equal(r.major, 11)
  assert.equal(await J.findJava(21, { runtimesDir: path.join(dir, 'nada'), env: {}, platform: 'linux', probe: async (f) => (f === 'java' ? 11 : null) }), null)
  r = await J.findJava(17, { runtimesDir: dir, env: { HUMBLECHAT_JAVA: '/mi/java' }, platform: 'linux', probe: async (f) => (f === '/mi/java' ? 25 : null) })
  assert.equal(r.source, 'env')
})

test('adoptiumAsset: elige un paquete con huella y enlace; rechaza lo raro', async () => {
  const pkg = (o) => ({ binary: { package: { link: 'https://github.com/x.tar.gz', checksum: 'a'.repeat(64), name: 'jre.tar.gz', size: 123, ...o } } })
  const a = await J.adoptiumAsset(21, { platform: 'linux', arch: 'x64', getJson: async (u) => { assert.match(u, /^https:\/\/api\.adoptium\.net\/v3\/assets\/latest\/21\/hotspot\?architecture=x64&image_type=jre&os=linux/); return [pkg({ checksum: 'zz' }), pkg()] } })
  assert.equal(a.sha256, 'a'.repeat(64)); assert.equal(a.size, 123)
  await assert.rejects(J.adoptiumAsset(21, { platform: 'linux', arch: 'x64', getJson: async () => [pkg({ checksum: 'zz' })] }), /No hay un Java 21/)
  await assert.rejects(J.adoptiumAsset(21, { platform: 'linux', arch: 'x64', getJson: async () => [pkg({ name: 'jre.exe' })] }), /No hay un Java/)
  await assert.rejects(J.adoptiumAsset(21, { platform: 'freebsd', arch: 'x64', getJson: async () => [] }), /no tiene Java oficial/)
  await assert.rejects(J.adoptiumAsset(21, { platform: 'linux', arch: 'ia32', getJson: async () => [] }), /no tiene Java oficial/)
})

test('ensureJava: si ya hay uno no descarga; si no, baja con huella, descomprime y comprueba que arranca', async () => {
  const dir = tmp(); const steps = []
  const have = await J.ensureJava(17, { runtimesDir: dir, env: {}, platform: 'linux', probe: async () => 21, dl: async () => assert.fail('no debía descargar') })
  assert.equal(have.major, 21)

  const calls = []
  const r = await J.ensureJava(21, {
    runtimesDir: dir, env: {}, platform: 'linux', arch: 'x64', onStep: (s) => steps.push(s.step),
    probe: async (f) => (f === 'java' ? null : 21),
    getJson: async () => [{ binary: { package: { link: 'https://github.com/j.tar.gz', checksum: 'b'.repeat(64), name: 'jre.tar.gz', size: 5 } } }],
    dl: async (url, dest, o) => { calls.push({ url, o }); fs.writeFileSync(dest, 'x') },
    untar: async (_a, d) => { fs.mkdirSync(path.join(d, 'jdk-21', 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, 'jdk-21', 'bin', 'java'), '') }
  })
  assert.equal(r.source, 'download'); assert.equal(r.major, 21)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].o.sha256, 'b'.repeat(64)); assert.deepEqual(calls[0].o.allowHost, J.ALLOW)
  assert.ok(fs.existsSync(path.join(dir, 'jre-21', 'jdk-21', 'bin', 'java')))
  assert.deepEqual(fs.readdirSync(dir).sort(), ['jre-21'], 'no quedan el archivo ni carpetas temporales')
  assert.ok(steps.includes('java-unpack'))
})

test('ensureJava: un archivo sin Java dentro, o un Java que no arranca, es un error y no deja restos', async () => {
  const dir = tmp()
  const base = { runtimesDir: dir, env: {}, platform: 'linux', arch: 'x64', probe: async () => null, getJson: async () => [{ binary: { package: { link: 'https://github.com/j.tar.gz', checksum: 'c'.repeat(64), name: 'jre.tar.gz', size: 5 } } }], dl: async (_u, d) => fs.writeFileSync(d, 'x') }
  await assert.rejects(J.ensureJava(21, { ...base, untar: async (_a, d) => fs.mkdirSync(d, { recursive: true }) }), /no trae el programa/)
  assert.deepEqual(fs.readdirSync(dir), [])
  await assert.rejects(J.ensureJava(21, { ...base, untar: async (_a, d) => { fs.mkdirSync(path.join(d, 'x', 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, 'x', 'bin', 'java'), '') } }), /no arranca/)
})
