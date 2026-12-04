'use strict'
// Instalación automática del servidor de Minecraft (src/core/gameinstall.js) contra un «Mojang» falso en local: versiones, descarga con SHA-1,
// Java de Mojang y todo lo hostil (firma mala, rutas con «..», tamaños, direcciones ajenas, cancelar, redirecciones).
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { Installer, runtimeKey, safeRel } = require('../src/core/gameinstall')

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-inst-'))

let srv, origin
let routes = {}
let hits = []
let sharedSlow = null

before(async () => {
  srv = http.createServer((q, r) => {
    hits.push(q.url)
    const f = routes[q.url]
    if (!f) { r.statusCode = 404; return r.end() }
    f(q, r)
  })
  await new Promise((res) => srv.listen(0, '127.0.0.1', res))
  origin = `http://127.0.0.1:${srv.address().port}`
})
after(() => srv.close())

const send = (body, type = 'application/octet-stream') => (_q, r) => { r.setHeader('content-type', type); r.end(body) }
const JAR = Buffer.from('PK-este-es-un-server.jar-de-mentira'.repeat(200))

/** Monta un «Mojang» con una versión de Minecraft y un componente de Java; `tweak` deja romper lo que se quiera. */
function mount({ jar = JAR, files = null, tweak = {} } = {}) {
  routes = {}
  hits = []
  const javaFiles = files || {
    'bin': { type: 'directory' }, 'lib': { type: 'directory' },
    'bin/java': { type: 'file', executable: true, body: Buffer.from('#!/bin/sh\necho \'openjdk version "21.0.3"\' >&2\n') },
    'lib/modules': { type: 'file', body: crypto.randomBytes(4096) },
    'legal/x': { type: 'link', target: '../../../etc/passwd' }
  }
  const man = { files: {} }
  for (const [rel, f] of Object.entries(javaFiles)) {
    if (f.type !== 'file') { man.files[rel] = { type: f.type, ...(f.target ? { target: f.target } : {}) }; continue }
    const url = `${origin}/data/${sha1(Buffer.from(rel))}`
    routes[`/data/${sha1(Buffer.from(rel))}`] = send(f.body)
    man.files[rel] = { type: 'file', executable: !!f.executable, downloads: { raw: { sha1: tweak.badFileSha === rel ? '0'.repeat(40) : sha1(f.body), size: f.body.length, url } } }
  }
  const manBody = Buffer.from(JSON.stringify(man))
  routes['/runtime/man.json'] = send(manBody)
  routes['/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json'] = send(JSON.stringify({
    linux: { 'java-runtime-delta': [{ manifest: { sha1: sha1(manBody), size: manBody.length, url: `${origin}/runtime/man.json` } }] },
    'windows-x64': { 'java-runtime-delta': [{ manifest: { sha1: sha1(manBody), size: manBody.length, url: `${origin}/runtime/man.json` } }] }
  }))
  const vj = Buffer.from(JSON.stringify({ downloads: { server: { sha1: tweak.badJarSha ? '1'.repeat(40) : sha1(jar), size: tweak.jarSize ?? jar.length, url: `${origin}/data/server.jar` } }, javaVersion: { component: 'java-runtime-delta', majorVersion: 21 } }))
  routes['/data/server.jar'] = tweak.slowJar ? (_q, r) => { r.write(jar.subarray(0, 100)); sharedSlow = r } : tweak.redirectJar ? (_q, r) => { r.statusCode = 302; r.setHeader('location', tweak.redirectJar); r.end() } : send(jar)
  routes['/vj/1.99.json'] = send(vj)
  routes['/mc/game/version_manifest_v2.json'] = send(JSON.stringify({
    latest: { release: '1.99', snapshot: '1.99' },
    versions: [
      { id: '1.99', type: 'release', url: `${origin}/vj/1.99.json`, sha1: tweak.badVjSha ? '2'.repeat(40) : sha1(vj) },
      { id: '25w01a', type: 'snapshot', url: `${origin}/vj/x.json`, sha1: '3'.repeat(40) },
      { id: '../../etc', type: 'release', url: `${origin}/vj/1.99.json`, sha1: sha1(vj) }
    ]
  }))
  return new Installer({ meta: origin, origins: [origin], limits: tweak.limits })
}

test('runtimeKey y safeRel', () => {
  assert.equal(runtimeKey('linux', 'x64'), 'linux')
  assert.equal(runtimeKey('win32', 'x64'), 'windows-x64')
  assert.equal(runtimeKey('linux', 'arm64'), null)
  for (const ok of ['bin/java', 'lib/server/libjvm.so', 'a']) assert.equal(safeRel(ok), ok)
  for (const bad of ['', '../x', 'a/../b', '/etc/passwd', 'a//b', 'a\\b', 'C:x', 'a/./b', 'a\0b', 'x'.repeat(400)]) assert.equal(safeRel(bad), null, JSON.stringify(bad))
})

test('versiones: solo «release» con id sano; la última es la que dice Mojang', async () => {
  const ins = mount()
  const v = await ins.versions()
  assert.equal(v.latest, '1.99')
  assert.deepEqual(v.versions.map((x) => x.id), ['1.99'])
})

test('instalar el servidor: se baja, se verifica y deja server.jar', async () => {
  const ins = mount()
  const dir = path.join(tmp(), 'srv')
  const steps = []
  const r = await ins.installServer({ version: '1.99', dir, onProgress: (p) => steps.push(p.step) })
  assert.equal(r.major, 21); assert.equal(r.component, 'java-runtime-delta')
  assert.deepEqual(fs.readFileSync(path.join(dir, 'server.jar')), JAR)
  assert.ok(steps.includes('server'))
  assert.deepEqual(fs.readdirSync(dir), ['server.jar'], 'sin restos .part')
})

test('instalar: firma mala del jar → no queda nada', async () => {
  const ins = mount({ tweak: { badJarSha: true } })
  const dir = path.join(tmp(), 'srv')
  await assert.rejects(ins.installServer({ version: '1.99', dir }), /firma|SHA-1/)
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [])
})

test('instalar: la ficha de la versión con firma mala se rechaza', async () => {
  const ins = mount({ tweak: { badVjSha: true } })
  await assert.rejects(ins.installServer({ version: '1.99', dir: path.join(tmp(), 's') }), /firma|SHA-1/)
})

test('instalar: versiones inventadas o con trucos se rechazan sin tocar la red', async () => {
  const ins = mount()
  for (const v of ['../../etc', '25w01a', '', 'x/y', 5, null]) await assert.rejects(ins.installServer({ version: v, dir: path.join(tmp(), 's') }), /Versión|lista/)
})

test('instalar: un jar mayor de lo que dice, o de lo permitido, se corta', async () => {
  let ins = mount({ tweak: { jarSize: 10 } })
  await assert.rejects(ins.installServer({ version: '1.99', dir: path.join(tmp(), 's') }), /más grande|incompleto/)
  ins = mount({ tweak: { limits: { SERVER_BYTES: 100 } } })
  await assert.rejects(ins.installServer({ version: '1.99', dir: path.join(tmp(), 's') }), /más grande/)
})

test('solo habla con Mojang: una redirección a otro sitio se rechaza', async () => {
  const ins = mount({ tweak: { redirectJar: 'https://evil.example.com/server.jar' } })
  await assert.rejects(ins.installServer({ version: '1.99', dir: path.join(tmp(), 's') }), /no permitida/)
  const bad = new Installer({ meta: 'http://127.0.0.1:1' }) // sin origen de pruebas: ni siquiera el local vale
  await assert.rejects(bad.versions(), /no permitida/)
  assert.equal(new Installer()._allowed('https://piston-data.mojang.com/v1/objects/a/server.jar')?.hostname, 'piston-data.mojang.com')
  for (const h of ['http://piston-data.mojang.com/x', 'https://evil.mojang.com.attacker.net/x', 'https://u:p@piston-data.mojang.com/x', 'https://piston-data.mojang.com:8443/x', 'https://mojang.com/x', 'file:///etc/passwd', 'ftp://piston-data.mojang.com/x'])
    assert.equal(new Installer()._allowed(h), null, h)
})

test('cancelar a mitad de la descarga', async () => {
  const ins = mount({ tweak: { slowJar: true } })
  const ac = new AbortController()
  const dir = path.join(tmp(), 's')
  const p = ins.installServer({ version: '1.99', dir, signal: ac.signal })
  await new Promise((r) => setTimeout(r, 300))
  ac.abort()
  await assert.rejects(p, /Cancelado/)
  try { sharedSlow?.destroy() } catch {}
  assert.ok(!fs.existsSync(path.join(dir, 'server.jar')) && !fs.existsSync(path.join(dir, 'server.jar.part')))
})

test('Java de Mojang: se baja entero, ejecutable, sin enlaces, y se comprueba que arranca', async () => {
  const ins = mount()
  const runtimeDir = path.join(tmp(), 'runtime')
  const steps = []
  const r = await ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir, platform: 'linux', arch: 'x64', have: async () => null, onProgress: (p) => steps.push(p.pct), verify: async () => 21 })
  assert.equal(r.file, path.join(runtimeDir, 'java-runtime-delta', 'bin', 'java'))
  // el bit de ejecución solo existe en sistemas POSIX (en NTFS el modo nunca lo lleva)
  if (process.platform !== 'win32') assert.ok(fs.statSync(r.file).mode & 0o100, 'ejecutable')
  assert.ok(fs.existsSync(path.join(runtimeDir, 'java-runtime-delta', 'lib', 'modules')))
  assert.ok(!fs.existsSync(path.join(runtimeDir, 'java-runtime-delta', 'legal')), 'los enlaces no se crean')
  assert.ok(steps.at(-1) >= 99)
  assert.deepEqual(fs.readdirSync(runtimeDir), ['java-runtime-delta'], 'sin carpeta temporal')
})

test('Java: si ya hay uno que sirve, no se baja nada', async () => {
  const ins = mount()
  const r = await ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir: tmp(), have: async () => ({ file: 'java' }) })
  assert.equal(r, null)
  assert.deepEqual(hits, [])
})

test('Java: un archivo con firma mala descarta TODO (no queda un Java a medias)', async () => {
  const ins = mount({ tweak: { badFileSha: 'lib/modules' } })
  const runtimeDir = path.join(tmp(), 'rt')
  await assert.rejects(ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir, platform: 'linux', arch: 'x64', have: async () => null }), /firma|SHA-1/)
  assert.deepEqual(fs.existsSync(runtimeDir) ? fs.readdirSync(runtimeDir) : [], [])
})

test('Java: nombres con «..» o absolutos en la lista no escriben fuera', async () => {
  const root = tmp()
  const files = { 'bin': { type: 'directory' }, 'bin/java': { type: 'file', executable: true, body: Buffer.from('x') }, '../escapa': { type: 'file', body: Buffer.from('MAL') }, '/tmp/absoluto-hc': { type: 'file', body: Buffer.from('MAL') } }
  const ins = mount({ files })
  const runtimeDir = path.join(root, 'rt')
  await ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir, platform: 'linux', arch: 'x64', have: async () => null })
  assert.ok(!fs.existsSync(path.join(root, 'escapa')) && !fs.existsSync(path.join(runtimeDir, 'escapa')) && !fs.existsSync('/tmp/absoluto-hc'))
  assert.ok(fs.existsSync(path.join(runtimeDir, 'java-runtime-delta', 'bin', 'java')))
})

test('Java: demasiado grande o con demasiados archivos se rechaza; plataforma sin Java también', async () => {
  let ins = mount({ tweak: { limits: { RUNTIME_BYTES: 100 } } })
  await assert.rejects(ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir: tmp(), platform: 'linux', arch: 'x64', have: async () => null }), /más grande/)
  ins = mount({ tweak: { limits: { RUNTIME_FILES: 1 } } })
  await assert.rejects(ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir: tmp(), platform: 'linux', arch: 'x64', have: async () => null }), /demasiados|no es válida/)
  ins = mount()
  await assert.rejects(ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir: tmp(), platform: 'linux', arch: 'arm64', have: async () => null }), /no publica Java/)
  await assert.rejects(ins.ensureJava({ component: '../x', major: 21, runtimeDir: tmp(), have: async () => null }), /Componente/)
})

test('Java: si lo descargado no arranca, lo dice', async () => {
  const ins = mount()
  await assert.rejects(ins.ensureJava({ component: 'java-runtime-delta', major: 21, runtimeDir: tmp(), platform: 'linux', arch: 'x64', have: async () => null, verify: async () => null }), /no arranca/)
})
