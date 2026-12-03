'use strict'
// Buscar Java en el equipo (src/core/javart.js). Pchat no descarga Java: solo lo busca.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const J = require('../src/core/javart')

test('parseJavaMajor: las formas de «java -version»', () => {
  assert.equal(J.parseJavaMajor('openjdk version "21.0.2" 2024-01-16'), 21)
  assert.equal(J.parseJavaMajor('openjdk version "27.0.1.1" 2026-11-17'), 27)
  assert.equal(J.parseJavaMajor('java version "1.8.0_402"'), 8)
  assert.equal(J.parseJavaMajor('openjdk version "17" 2021-09-14'), 17)
  assert.equal(J.parseJavaMajor('bash: java: command not found'), null)
  assert.equal(J.parseJavaMajor(''), null)
})

test('probeJava: usa el entorno que se le da y no lanza si no existe', async () => {
  let seen = null
  const run = (file, args, opts, cb) => { seen = { file, args, env: opts.env }; cb(null, '', 'openjdk version "21.0.1"') }
  assert.equal(await J.probeJava('java', { run, env: { PATH: '/x' } }), 21)
  assert.deepEqual(seen.args, ['-version']); assert.deepEqual(seen.env, { PATH: '/x' })
  assert.equal(await J.probeJava('java', { run: (f, a, o, cb) => cb(new Error('ENOENT'), '', '') }), null)
  assert.equal(await J.probeJava('java', { run: () => { throw new Error('boom') } }), null)
})

test('findJava: se queda con el Java más NUEVO que sirva, y lo fijado a mano manda', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-jvm-'))
  for (const n of ['jdk-21', 'jdk-8']) { fs.mkdirSync(path.join(d, n, 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, n, 'bin', 'java'), '') }
  const reg = { java: 17, '/mio/java': 11, [path.join(d, 'jdk-21', 'bin', 'java')]: 21, [path.join(d, 'jdk-8', 'bin', 'java')]: 8 }
  const probe = async (f) => reg[f] ?? null
  const r = await J.findJava(8, { env: {}, platform: 'linux', probe, dirs: [d] })
  assert.equal(r.major, 21); assert.equal(r.file, path.join(d, 'jdk-21', 'bin', 'java'))
  assert.equal(await J.findJava(25, { env: {}, platform: 'linux', probe, dirs: [d] }), null, 'ninguno llega a 25')
  assert.equal((await J.findJava(18, { env: {}, platform: 'linux', probe, dirs: [d] })).major, 21)
  const forced = await J.findJava(8, { env: { HUMBLECHAT_JAVA: '/mio/java' }, platform: 'linux', probe, dirs: [d] })
  assert.equal(forced.file, '/mio/java'); assert.equal(forced.source, 'env')
  assert.equal(await J.findJava(8, { env: {}, platform: 'linux', probe: async () => null, dirs: [] }), null)
})

test('findJava: JAVA_HOME y las carpetas del sistema se miran en Windows y en Linux', () => {
  assert.ok(J.systemJavaDirs('linux').includes('/usr/lib/jvm'))
  const w = J.systemJavaDirs('win32', { ProgramFiles: 'C:\\Program Files' })
  assert.ok(w.some((x) => /Eclipse Adoptium/.test(x)))
})
