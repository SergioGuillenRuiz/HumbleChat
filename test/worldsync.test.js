'use strict'
// Alojamiento rotativo: el mundo (src/core/worldsync.js) con carpetas de verdad: manifiesto, diferencias, copia consistente y, sobre todo,
// que lo que llega de otra persona no pueda escribir fuera de la partida ni dejar un programa en la carpeta del servidor.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const W = require('../src/core/worldsync')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-ws-'))
const rm = (d) => fs.rmSync(d, { recursive: true, force: true })
const put = (root, rel, data) => { const p = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data) }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const entry = (p, data) => ({ p, s: Buffer.byteLength(data), h: sha(data) })
const manifestOf = (files) => ({ files, wv: W.wvOf(files) })

/** Un servidor de Terraria de mentira: el programa, la partida y cosas que no son de la partida. */
function terraria(root) {
  put(root, 'start.sh', '#!/bin/sh\necho hola\n')
  put(root, 'TerrariaServer.exe', 'MZ…')
  put(root, 'serverconfig.txt', 'maxplayers=8\nport=7777\n')
  put(root, 'Worlds/Mundo.wld', crypto.randomBytes(5000))
  put(root, 'Worlds/Mundo.wld.bak', crypto.randomBytes(3000))
  put(root, 'Logs/server.log', 'ruido')
}

test('el manifiesto trae solo la partida (no el programa, ni los guiones, ni los registros) y su hash no depende del orden', async () => {
  const d = tmp()
  try {
    terraria(d)
    const m = await W.buildManifest(d, 'terraria')
    assert.deepEqual(m.files.map((f) => f.p).sort(), ['Worlds/Mundo.wld', 'Worlds/Mundo.wld.bak', 'serverconfig.txt'])
    assert.equal(m.total, 5000 + 3000 + Buffer.byteLength('maxplayers=8\nport=7777\n'))
    assert.equal(W.wvOf([...m.files].reverse()), m.wv)
    for (const f of m.files) assert.equal(f.h, sha(fs.readFileSync(path.join(d, ...f.p.split('/')))))
  } finally { rm(d) }
})

test('un juego sin plantilla no se reparte (no se sabe qué es la partida y qué es el programa)', async () => {
  const d = tmp()
  try {
    put(d, 'saves/a.dat', 'x')
    await assert.rejects(() => W.buildManifest(d, 'valheim'), /todavía no se puede repartir/)
    await assert.rejects(() => W.buildManifest(d, null), /todavía no se puede repartir/)
    assert.equal(W.supported('minecraft'), true)
    assert.equal(W.supported('valheim'), false)
  } finally { rm(d) }
})

test('la caché evita releer lo que no cambió y se entera de lo que sí', async () => {
  const d = tmp()
  try {
    terraria(d)
    const cache = new Map()
    const a = await W.buildManifest(d, 'terraria', { cache })
    // si el hash en la caché fuera lo que se usa, un archivo con la MISMA fecha y tamaño no se relee: se comprueba envenenándola
    const k = 'Worlds/Mundo.wld'
    cache.set(k, { ...cache.get(k), h: 'e'.repeat(64) })
    const b = await W.buildManifest(d, 'terraria', { cache })
    assert.equal(b.files.find((f) => f.p === k).h, 'e'.repeat(64), 'sin cambios, se fía de la caché')
    // al cambiar el contenido (y el tamaño) se relee
    put(d, k, 'otra cosa')
    const c = await W.buildManifest(d, 'terraria', { cache })
    assert.equal(c.files.find((f) => f.p === k).h, sha('otra cosa'))
    assert.notEqual(c.wv, a.wv)
    // y lo que desaparece sale de la caché
    fs.rmSync(path.join(d, 'Worlds', 'Mundo.wld.bak'))
    await W.buildManifest(d, 'terraria', { cache })
    assert.equal(cache.has('Worlds/Mundo.wld.bak'), false)
  } finally { rm(d) }
})

test('Minecraft: los mundos y las listas, pero ni mods, ni plugins, ni el jar', async () => {
  const d = tmp()
  try {
    put(d, 'server.jar', 'JAR'); put(d, 'start.sh', 'x'); put(d, 'server.properties', 'level-name=mundo\n')
    put(d, 'ops.json', '[]'); put(d, 'mundo/level.dat', 'L'); put(d, 'mundo/region/r.0.0.mca', 'R'); put(d, 'mundo_nether/DIM-1/region/r.0.0.mca', 'N')
    put(d, 'plugins/malo.jar', 'JAR'); put(d, 'mods/malo.jar', 'JAR'); put(d, 'logs/latest.log', 'l')
    const m = await W.buildManifest(d, 'minecraft')
    assert.deepEqual(m.files.map((f) => f.p).sort(), ['mundo/level.dat', 'mundo/region/r.0.0.mca', 'mundo_nether/DIM-1/region/r.0.0.mca', 'ops.json', 'server.properties'])
  } finally { rm(d) }
})

test('diff: trae lo que falta o cambió y quita lo que sobra; igual con igual no hace nada', () => {
  const a = manifestOf([entry('Worlds/a.wld', 'A'), entry('Worlds/b.wld', 'B'), entry('serverconfig.txt', 'C')])
  const b = manifestOf([entry('Worlds/a.wld', 'A'), entry('Worlds/b.wld', 'B2'), entry('Worlds/c.wld', 'C')])
  const d = W.diff(a, b)
  assert.deepEqual(d.get.map((f) => f.p).sort(), ['Worlds/b.wld', 'Worlds/c.wld'])
  assert.deepEqual(d.del, ['serverconfig.txt'])
  assert.equal(d.bytes, 2 + 1)
  const same = W.diff(a, a)
  assert.deepEqual([same.get, same.del], [[], []])
})

test('cleanPath: rutas relativas de la partida; todo lo demás fuera', () => {
  const ok = ['Worlds/Mundo.wld', 'Worlds/sub dir/x.bak', 'serverconfig.txt']
  for (const p of ok) assert.equal(W.cleanPath('terraria', p), p)
  const bad = ['', '/Worlds/a.wld', 'Worlds/', '../Worlds/a.wld', 'Worlds/../a', 'Worlds/./a', 'Worlds//a', 'Worlds\\a.wld', 'C:/x', 'Worlds/a:b', 'Worlds/.oculto', 'Worlds/.ssh/id',
    'Worlds/malo.exe', 'Worlds/malo.dll', 'Worlds/malo.sh', 'Worlds/malo.bat', 'Worlds/malo.jar', 'Worlds/malo.ps1', 'Worlds/malo.js', 'Worlds/malo.so.1', 'Worlds/malo.LNK', 'Worlds/malo.desktop',
    'Worlds/CON', 'Worlds/nul.txt', 'Worlds/aux.wld', 'Worlds/fin.', 'Worlds/fin ', 'Worlds/a\u0000b', 'Worlds/a\u202eb', 'Worlds/' + 'x'.repeat(101),
    'start.sh', 'TerrariaServer.exe', 'Logs/x.log', 'plugins/x', '.pchat-sync/x', 'otra/x.wld', 'banlist.txt/extra', 'a/b/c/d/e/f/g/h/i/j/k/l/m.wld', 'Worlds/' + 'a/'.repeat(11) + 'b.wld']
  for (const p of bad) assert.equal(W.cleanPath('terraria', p), null, JSON.stringify(p))
  for (const p of [null, 5, {}, [], undefined]) assert.equal(W.cleanPath('terraria', p), null)
  assert.equal(W.cleanPath('valheim', 'Worlds/a.wld'), null)
  assert.equal(W.cleanPath('terraria', 'x'.repeat(301)), null)
})

test('cleanPath: nunca sobre el archivo con el que se arranca el servidor', () => {
  assert.equal(W.cleanPath('factorio', 'saves/mapa.zip', { launchRel: 'saves/mapa.zip' }), null)
  assert.equal(W.cleanPath('factorio', 'saves/mapa.zip', { launchRel: 'SAVES' }), null, 'ni dentro de una carpeta que lo contenga, sin mirar mayúsculas')
  assert.equal(W.cleanPath('factorio', 'saves/mapa.zip', { launchRel: 'bin/x64/factorio' }), 'saves/mapa.zip')
})

test('Minecraft: los primeros niveles que valen son carpetas de mundo y las listas; el resto no', () => {
  assert.equal(W.cleanPath('minecraft', 'mundo/level.dat'), 'mundo/level.dat')
  assert.equal(W.cleanPath('minecraft', 'ops.json'), 'ops.json')
  assert.equal(W.cleanPath('minecraft', 'server.properties'), 'server.properties')
  for (const p of ['server.jar', 'eula.txt', 'start.sh', 'libraries/x/y.dat', 'versions/1.21/x.dat', 'mods/m.dat', 'plugins/p/data.dat', 'mundo/plugins.jar', 'mundo/run.sh', 'mundo/.git/config']) assert.equal(W.cleanPath('minecraft', p), null, p)
  // una carpeta con cualquier otro nombre normal puede ser un mundo (lo que decide qué mundos hay es quien reparte, y aquí no entra nada ejecutable)
  assert.equal(W.cleanPath('minecraft', 'config/x.dat'), 'config/x.dat')
})

test('cleanManifest: estricto, sin repetidos (ni por mayúsculas), con el hash del conjunto cuadrando y con topes', () => {
  const f = [entry('Worlds/a.wld', 'A'), entry('serverconfig.txt', 'C')]
  const good = manifestOf(f)
  const m = W.cleanManifest('terraria', good)
  assert.equal(m.files.length, 2)
  assert.equal(m.total, 2)
  const bad = [
    null, 5, {}, { files: 'x', wv: good.wv },
    { ...good, wv: 'f'.repeat(64) },
    { ...good, wv: 'xx' },
    { files: [...f, entry('worlds/A.WLD', 'A')], wv: W.wvOf([...f, entry('worlds/A.WLD', 'A')]) }, // choca con otro por mayúsculas
    { files: [...f, f[0]], wv: W.wvOf([...f, f[0]]) },
    manifestOf([{ ...f[0], extra: 1 }]),
    manifestOf([{ p: 'Worlds/a.wld', s: -1, h: sha('A') }]),
    manifestOf([{ p: 'Worlds/a.wld', s: 1.5, h: sha('A') }]),
    manifestOf([{ p: 'Worlds/a.wld', s: 1, h: 'zz' }]),
    manifestOf([{ p: 'Worlds/a.wld', s: W.LIMITS.FILE_MAX + 1, h: sha('A') }]),
    manifestOf([entry('Worlds/malo.exe', 'x')]),
    manifestOf([entry('../fuera.wld', 'x')])
  ]
  for (const b of bad) assert.equal(W.cleanManifest('terraria', b), null, JSON.stringify(b)?.slice(0, 80))
  // topes
  assert.equal(W.cleanManifest('terraria', good, { limits: { ...W.LIMITS, MAX_FILES: 1 } }), null)
  assert.equal(W.cleanManifest('terraria', good, { limits: { ...W.LIMITS, MAX_BYTES: 1 } }), null)
})

test('applyStage: pone lo nuevo, cambia lo distinto, quita lo que sobra y deja el programa tal cual', async () => {
  const src = tmp(); const dst = tmp()
  try {
    terraria(dst)
    const old = await W.buildManifest(dst, 'terraria')
    // la versión nueva: cambia el mundo, desaparece la copia .bak, aparece otro mundo
    const w1 = crypto.randomBytes(6000); const w2 = crypto.randomBytes(2000)
    const remote = manifestOf([entry('Worlds/Mundo.wld', w1), entry('Worlds/Otro.wld', w2), { p: 'serverconfig.txt', s: old.files.find((f) => f.p === 'serverconfig.txt').s, h: old.files.find((f) => f.p === 'serverconfig.txt').h }])
    const stage = W.stageDir(dst, remote.wv)
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/Mundo.wld')), w1)
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/Otro.wld')), w2)
    const r = W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage })
    assert.deepEqual(r, { put: 2, removed: 1 })
    assert.deepEqual(fs.readFileSync(path.join(dst, 'Worlds', 'Mundo.wld')), w1)
    assert.deepEqual(fs.readFileSync(path.join(dst, 'Worlds', 'Otro.wld')), w2)
    assert.equal(fs.existsSync(path.join(dst, 'Worlds', 'Mundo.wld.bak')), false)
    assert.equal(fs.readFileSync(path.join(dst, 'start.sh'), 'utf8'), '#!/bin/sh\necho hola\n', 'el programa no se toca')
    assert.equal(fs.existsSync(path.join(dst, 'TerrariaServer.exe')), true)
    assert.equal(fs.existsSync(path.join(dst, 'Logs', 'server.log')), true, 'lo que no es de la partida tampoco se quita')
    const after = await W.buildManifest(dst, 'terraria')
    assert.equal(after.wv, remote.wv, 'queda exactamente igual que la versión recibida')
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dst, 'Worlds', 'Otro.wld')).mode & 0o111, 0, 'sin bits de ejecución')
  } finally { rm(src); rm(dst) }
})

test('applyStage: si falta algo o no mide lo que dice, no toca NADA', async () => {
  const dst = tmp()
  try {
    terraria(dst)
    const old = await W.buildManifest(dst, 'terraria')
    const w1 = Buffer.from('mundo nuevo'); const w2 = Buffer.from('otro')
    const remote = manifestOf([entry('Worlds/Mundo.wld', w1), entry('Worlds/Otro.wld', w2)])
    const stage = W.stageDir(dst, remote.wv)
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/Mundo.wld')), w1)
    const before = (await W.buildManifest(dst, 'terraria')).wv
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage }), /Falta parte/)
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/Otro.wld')), 'demasiado largo para lo que dice')
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage }), /no cuadra/)
    assert.equal((await W.buildManifest(dst, 'terraria')).wv, before, 'la carpeta del servidor sigue igual')
  } finally { rm(dst) }
})

test('applyStage: un manifiesto con rutas malas se rechaza entero y no se escribe nada fuera', async () => {
  const dst = tmp(); const out = tmp()
  try {
    terraria(dst)
    const old = await W.buildManifest(dst, 'terraria')
    for (const p of ['../' + path.basename(out) + '/pwn.wld', 'Worlds/../../pwn.wld', 'start.sh', 'Worlds/pwn.exe', 'Worlds/.bashrc']) {
      const remote = manifestOf([entry(p, 'x')])
      const stage = W.stageDir(dst, remote.wv)
      fs.mkdirSync(stage, { recursive: true })
      fs.writeFileSync(path.join(stage, W.stageName(p)), 'x')
      assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage }), /no es válida/, p)
    }
    assert.deepEqual(fs.readdirSync(out), [], 'nada escrito fuera')
    assert.equal(fs.readFileSync(path.join(dst, 'start.sh'), 'utf8'), '#!/bin/sh\necho hola\n')
  } finally { rm(dst); rm(out) }
})

test('applyStage: un enlace dentro de la carpeta no deja sacar lo recibido fuera de ella', { skip: process.platform === 'win32' && 'los enlaces simbólicos en Windows piden permisos' }, async () => {
  const dst = tmp(); const out = tmp()
  try {
    terraria(dst)
    fs.rmSync(path.join(dst, 'Worlds'), { recursive: true })
    fs.symlinkSync(out, path.join(dst, 'Worlds'), 'dir') // «Worlds» es un enlace a otra carpeta
    const old = { files: [] }
    const remote = manifestOf([entry('Worlds/pwn.wld', 'x')])
    const stage = W.stageDir(dst, remote.wv)
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/pwn.wld')), 'x')
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage }), /enlace/)
    assert.deepEqual(fs.readdirSync(out), [])
    // y un archivo que es un enlace tampoco se pisa
    fs.rmSync(path.join(dst, 'Worlds'))
    fs.mkdirSync(path.join(dst, 'Worlds'))
    fs.writeFileSync(path.join(out, 'secreto'), 'S')
    fs.symlinkSync(path.join(out, 'secreto'), path.join(dst, 'Worlds', 'pwn.wld'))
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: old, stage }), /enlace/)
    assert.equal(fs.readFileSync(path.join(out, 'secreto'), 'utf8'), 'S')
  } finally { rm(dst); rm(out) }
})

test('applyStage: una carpeta donde va un archivo (o al revés) se rechaza', async () => {
  const dst = tmp()
  try {
    terraria(dst)
    fs.mkdirSync(path.join(dst, 'Worlds', 'Mundo.wld.dir'))
    const remote = manifestOf([entry('Worlds/Mundo.wld.dir', 'x')])
    const stage = W.stageDir(dst, remote.wv)
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, W.stageName('Worlds/Mundo.wld.dir')), 'x')
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: remote, local: { files: [] }, stage }), /carpeta/)
    const r2 = manifestOf([entry('Worlds/Mundo.wld/dentro.wld', 'x')])
    const s2 = W.stageDir(dst, r2.wv)
    fs.mkdirSync(s2, { recursive: true })
    fs.writeFileSync(path.join(s2, W.stageName('Worlds/Mundo.wld/dentro.wld')), 'x')
    assert.throws(() => W.applyStage({ root: dst, game: 'terraria', manifest: r2, local: { files: [] }, stage: s2 }), /archivo donde/)
  } finally { rm(dst) }
})

test('snapshotTo: copia consistente de la partida viva; sus hashes son los de la COPIA aunque la viva cambie después', async () => {
  const d = tmp(); const snap = path.join(tmp(), 'snap')
  try {
    terraria(d)
    const m = await W.snapshotTo(d, 'terraria', snap)
    assert.equal(m.files.length, 3)
    put(d, 'Worlds/Mundo.wld', 'la partida sigue cambiando') // la viva cambia con la copia ya hecha
    for (const f of m.files) {
      const c = fs.readFileSync(path.join(snap, W.stageName(f.p)))
      assert.equal(sha(c), f.h)
      assert.equal(c.length, f.s)
    }
    assert.equal(W.wvOf(m.files), m.wv)
    // y se puede aplicar tal cual en otra carpeta
    const other = tmp()
    try {
      terraria(other); put(other, 'Worlds/Mundo.wld', 'otra'); fs.rmSync(path.join(other, 'serverconfig.txt'))
      const local = await W.buildManifest(other, 'terraria')
      const r = W.applyStage({ root: other, game: 'terraria', manifest: m, local, stage: snap })
      assert.ok(r.put >= 2)
      assert.equal((await W.buildManifest(other, 'terraria')).wv, m.wv)
    } finally { rm(other) }
  } finally { rm(d); rm(path.dirname(snap)) }
})

test('pages parte el manifiesto en trozos pequeños y siempre devuelve al menos uno', () => {
  const files = Array.from({ length: 450 }, (_, i) => entry(`Worlds/m${i}.wld`, 'x' + i))
  const pg = W.pages(manifestOf(files))
  assert.deepEqual(pg.map((p) => p.length), [200, 200, 50])
  assert.deepEqual(pg.flat(), files)
  assert.deepEqual(W.pages({ files: [] }), [[]])
})

test('cleanStage borra lo que quedó a medias y respeta la sincronización en marcha', () => {
  const d = tmp()
  try {
    put(d, '.pchat-sync/aaaa/x', '1'); put(d, '.pchat-sync/bbbb/y', '2')
    W.cleanStage(d, 'bbbb')
    assert.deepEqual(fs.readdirSync(path.join(d, '.pchat-sync')), ['bbbb'])
    W.cleanStage(d)
    assert.equal(fs.existsSync(path.join(d, '.pchat-sync')), false)
  } finally { rm(d) }
})
