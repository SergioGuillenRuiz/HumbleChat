'use strict'
// Endurecimiento (auditoría de seguridad): variables de pruebas ignoradas en la app publicada, rutas que se pueden ofrecer, caracteres
// bidireccionales en nombres, marca de origen en Windows y un Decoder que no copia en cada trozo.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { scrub, isTestBuild } = require('../src/main/envguard')
const { PathGrants } = require('../src/main/pathgrant')
const { stripBidi } = require('../src/core/bidi')
const { cleanName } = require('../src/core/identity')
const { cleanChannelName } = require('../src/core/store')
const { safeName } = require('../src/core/xfer')
const { markFromInternet } = require('../src/core/motw')
const { Decoder, encodeJSON } = require('../src/core/frames')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-hard-'))

test('F2: en la app publicada se ignoran las HUMBLECHAT_* de pruebas (salvo la de Java); en pruebas y en desarrollo se conservan', () => {
  const mk = () => ({ HUMBLECHAT_NO_UPDATE_GATE: '1', HUMBLECHAT_UPDATE_URL: 'http://x', humblechat_key: 'abc', HUMBLECHAT_JAVA: '/usr/bin/java', PATH: '/bin', OTRA: '1' })
  const e1 = mk()
  const gone = scrub(e1, { packaged: true, testBuild: false })
  assert.deepEqual(gone.sort(), ['HUMBLECHAT_NO_UPDATE_GATE', 'HUMBLECHAT_UPDATE_URL', 'humblechat_key'])
  assert.deepEqual(Object.keys(e1).sort(), ['HUMBLECHAT_JAVA', 'OTRA', 'PATH'])
  const e2 = mk(); assert.deepEqual(scrub(e2, { packaged: true, testBuild: true }), []); assert.equal(e2.HUMBLECHAT_UPDATE_URL, 'http://x')
  const e3 = mk(); assert.deepEqual(scrub(e3, { packaged: false, testBuild: false }), []); assert.equal(e3.HUMBLECHAT_NO_UPDATE_GATE, '1')
})

test('F2: la marca de compilación de pruebas es un archivo en resources; las compilaciones publicadas no lo llevan', () => {
  const d = tmp()
  assert.equal(isTestBuild(d), false)
  assert.equal(isTestBuild(undefined), false)
  fs.writeFileSync(path.join(d, 'testbuild.flag'), 'x')
  assert.equal(isTestBuild(d), true)
  const cfgPath = require.resolve('../electron-builder.config.js')
  const has = (v) => { const old = process.env.HUMBLECHAT_TESTBUILD; if (v) process.env.HUMBLECHAT_TESTBUILD = v; else delete process.env.HUMBLECHAT_TESTBUILD; delete require.cache[cfgPath]; const c = require(cfgPath); if (old === undefined) delete process.env.HUMBLECHAT_TESTBUILD; else process.env.HUMBLECHAT_TESTBUILD = old; return c.extraResources.some((r) => r.to === 'testbuild.flag') }
  assert.equal(has(''), false, 'la compilación de publicar NO lleva la marca')
  assert.equal(has('1'), true, 'la de pruebas sí')
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'build', 'testbuild.flag')))
})

test('D2: solo se pueden ofrecer rutas que la persona acaba de soltar; caducan y hay tope', () => {
  let t = 1000
  const g = new PathGrants({ ttlMs: 100, max: 3, now: () => t })
  assert.equal(g.has('/etc/passwd'), false)
  assert.equal(g.has(undefined), false)
  assert.equal(g.grant('a\0b'), false)
  assert.equal(g.grant('/home/x/pelicula.mkv'), true)
  assert.equal(g.has('/home/x/pelicula.mkv'), true)
  assert.equal(g.has('/home/x/../x/pelicula.mkv'), true, 'la misma ruta, normalizada')
  assert.equal(g.has('/home/x/otra.mkv'), false)
  t += 101
  assert.equal(g.has('/home/x/pelicula.mkv'), false, 'caduca')
  for (const f of ['1', '2', '3', '4']) g.grant('/tmp/' + f)
  assert.equal(g.has('/tmp/1'), false, 'tope de rutas vigentes')
  assert.equal(g.has('/tmp/4'), true)
})

test('Otras: los caracteres de dirección del texto se quitan de nombres, canales y archivos; el árabe y el hebreo no se tocan', () => {
  assert.equal(stripBidi('foto\u202Egpj.exe'), 'fotogpj.exe')
  assert.equal(cleanName('An\u2066a\u2069 \u200Fruiz'), 'Ana ruiz')
  assert.equal(cleanName('مرحبا עולם'), 'مرحبا עולם')
  assert.equal(cleanChannelName('voice', 'Sala\u202E 1'), 'Sala 1')
  assert.equal(safeName('informe\u202Efdp.exe'), 'informefdp.exe')
})

test('Otras: marca de origen (Windows) solo en Windows y sin romper si el disco no la admite', () => {
  const writes = []
  assert.equal(markFromInternet('C:\\x\\a.exe', { platform: 'win32', write: (f, c) => writes.push([f, c]) }), true)
  assert.equal(writes[0][0], 'C:\\x\\a.exe:Zone.Identifier')
  assert.match(writes[0][1], /ZoneId=3/)
  assert.equal(markFromInternet('/x/a', { platform: 'linux', write: () => { throw new Error('no') } }), false)
  assert.equal(markFromInternet('C:\\x', { platform: 'win32', write: () => { throw new Error('FAT') } }), false)
})

test('Otras: el Decoder junta una trama grande UNA vez aunque llegue en trozos de 1400 bytes (no cuadrático) y sigue entendiendo varias tramas por trozo', () => {
  const got = []
  const d = new Decoder((m) => got.push(m), () => {}, (e) => { throw e })
  const grande = encodeJSON({ x: 'y'.repeat(3 * 1024 * 1024) })
  const orig = Buffer.concat
  let concats = 0
  Buffer.concat = (...a) => { concats++; return orig.apply(Buffer, a) }
  try { for (let i = 0; i < grande.length; i += 1400) d.push(grande.subarray(i, i + 1400)) } finally { Buffer.concat = orig }
  assert.equal(got.length, 1)
  assert.equal(got[0].x.length, 3 * 1024 * 1024)
  assert.ok(concats <= 3, `unos pocos Buffer.concat, no uno por trozo (${concats})`)
  // varias tramas en un trozo y una cabecera partida
  const m = Buffer.concat([encodeJSON({ a: 1 }), encodeJSON({ b: 2 }), encodeJSON({ c: 3 })])
  got.length = 0
  d.push(m.subarray(0, 2)); d.push(m.subarray(2, 40)); d.push(m.subarray(40))
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }, { c: 3 }])
})

test('Publicación: scripts/check-release.js exige los 8 archivos (ni uno menos ni uno de más ni vacío)', () => {
  const { check, expected } = require('../scripts/check-release')
  const d = tmp()
  for (const f of expected('1.2.3')) fs.writeFileSync(path.join(d, f), 'x')
  assert.equal(check(d, '1.2.3').ok, true)
  assert.equal(expected('1.2.3').length, 8)
  fs.unlinkSync(path.join(d, 'latest.yml'))
  assert.deepEqual(check(d, '1.2.3').missing, ['latest.yml'])
  fs.writeFileSync(path.join(d, 'latest.yml'), '')
  assert.deepEqual(check(d, '1.2.3').empty, ['latest.yml'])
  fs.writeFileSync(path.join(d, 'latest.yml'), 'x')
  fs.writeFileSync(path.join(d, 'Pchat-1.2.3-win.zip.blockmap'), 'x')
  assert.equal(check(d, '1.2.3').ok, false)
  assert.equal(check(d, 'abc').ok, false)
})
