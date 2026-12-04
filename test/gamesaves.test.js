'use strict'
// Ver los archivos de un servidor, encontrar sus mundos, decidir qué entra en una copia (src/core/gamesaves.js) y las copias de seguridad
// (src/core/gamebackups.js): crear, listar, podar, restaurar con marcha atrás y, sobre todo, que nada se salga de la carpeta del servidor.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const saves = require('../src/core/gamesaves')
const { Backups, BackupError } = require('../src/core/gamebackups')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sv-'))
const W = (dir, rel, data = 'x') => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const canLink = (() => { try { const d = tmp(); fs.symlinkSync(d, path.join(d, 'l')); return true } catch { return false } })()

function mcFolder() {
  const d = tmp()
  W(d, 'server.properties', 'level-name=Mi Mundo\nmotd=x\n')
  W(d, 'server.jar', 'jar'); W(d, 'eula.txt', 'eula=true\n'); W(d, 'logs/latest.log', 'log'); W(d, 'whitelist.json', '[]')
  W(d, 'Mi Mundo/level.dat', 'dat'); W(d, 'Mi Mundo/region/r.0.0.mca', 'a'.repeat(5000)); W(d, 'Mi Mundo/playerdata/p.dat', 'p')
  W(d, 'Mi Mundo_nether/DIM-1/region/r.0.0.mca', 'n'.repeat(300)); W(d, 'Mi Mundo_the_end/DIM1/region/r.0.0.mca', 'e')
  W(d, 'otra/cosa.txt', 'no es un mundo')
  return d
}

// ───────────── Rutas ─────────────
test('safeJoin / listDir / readText: solo dentro de la carpeta, con topes y sin leer binarios', async () => {
  const d = mcFolder()
  const l = await saves.listDir(d, '')
  assert.equal(l.up, null)
  assert.deepEqual(l.entries.filter((e) => e.dir).map((e) => e.name), ['logs', 'Mi Mundo', 'Mi Mundo_nether', 'Mi Mundo_the_end', 'otra'].sort((a, b) => a.localeCompare(b, 'es', { numeric: true, sensitivity: 'base' })))
  assert.ok(l.entries.findIndex((e) => !e.dir) > l.entries.findIndex((e) => e.dir), 'carpetas primero')
  const sub = await saves.listDir(d, 'Mi Mundo/region')
  assert.equal(sub.up, 'Mi Mundo'); assert.equal(sub.entries[0].name, 'r.0.0.mca'); assert.equal(sub.entries[0].size, 5000)
  const t = await saves.readText(d, 'server.properties'); assert.match(t.text, /level-name=Mi Mundo/); assert.equal(t.binary, false); assert.equal(t.truncated, false)
  const bin = path.join(d, 'raro.bin'); fs.writeFileSync(bin, Buffer.from([1, 2, 0, 3])); assert.equal((await saves.readText(d, 'raro.bin')).binary, true)
  W(d, 'grande.txt', 'z'.repeat(1000)); const big = await saves.readText(d, 'grande.txt', { max: 100 }); assert.equal(big.text.length, 100); assert.equal(big.truncated, true); assert.equal(big.size, 1000)
  for (const bad of ['..', '../x', 'a/../../x', '/etc/passwd', 'C:/Windows', 'a\\b', 'a\0b', 5, {}, 'x'.repeat(2000)]) {
    await assert.rejects(saves.listDir(d, bad), /no vale|existe/, String(bad)); await assert.rejects(saves.readText(d, bad), /no vale|existe|Elige/, String(bad))
  }
  await assert.rejects(saves.listDir(d, 'no-existe'), /Ya no existe/)
  await assert.rejects(saves.listDir(d, 'server.properties'), /no es una carpeta/)
  await assert.rejects(saves.readText(d, 'Mi Mundo'), /no es un archivo/)
  await assert.rejects(saves.readText(d, ''), /Elige un archivo/)
})

test('un enlace simbólico no se sigue: ni para salir de la carpeta ni para leer un archivo de fuera', { skip: !canLink }, async () => {
  const d = mcFolder(); const fuera = tmp(); W(fuera, 'secreto.txt', 'contraseña')
  fs.symlinkSync(fuera, path.join(d, 'escape')); fs.symlinkSync(path.join(fuera, 'secreto.txt'), path.join(d, 'secreto-link.txt'))
  await assert.rejects(saves.listDir(d, 'escape'), /se sale/)
  await assert.rejects(saves.readText(d, 'escape/secreto.txt'), /se sale/)
  await assert.rejects(saves.readText(d, 'secreto-link.txt'), /se sale/)
  const l = await saves.listDir(d, ''); assert.equal(l.entries.find((e) => e.name === 'escape').link, true, 'sale marcado como enlace')
  // dirStats y savePlan no entran en enlaces
  assert.equal((await saves.dirStats(d)).files, (await saves.dirStats(d)).files)
  const plan = await saves.savePlan(d, 'minecraft'); assert.ok(!plan.entries.some((e) => /escape|secreto/.test(e.rel)))
})

test('worlds: Minecraft (level-name y dimensiones), otros juegos por el nombre de la carpeta', async () => {
  const d = mcFolder()
  const w = await saves.worlds(d, 'minecraft')
  assert.deepEqual(w.map((x) => x.rel).sort(), ['Mi Mundo', 'Mi Mundo_nether', 'Mi Mundo_the_end'])
  const main = w.find((x) => x.main); assert.equal(main.rel, 'Mi Mundo'); assert.equal(main.files, 3); assert.equal(main.size, 3 + 5000 + 1)
  const d2 = tmp(); W(d2, 'Worlds/uno.wld', '1'); W(d2, 'Server.exe', 'x'); W(d2, 'config/c.json', '{}')
  assert.deepEqual((await saves.worlds(d2, null)).map((x) => x.rel), ['Worlds'])
  assert.deepEqual(await saves.worlds(path.join(d2, 'no-existe'), null), [])
  assert.equal(saves.mcLevelName(tmp()), 'world'); const d3 = tmp(); W(d3, 'server.properties', 'level-name=../fuera\n'); assert.equal(saves.mcLevelName(d3), 'world', 'un level-name malicioso no vale')
})

test('savePlan: Minecraft = mundos y listas; resto de juegos = todo menos programas, comprimidos, registros y cachés; con tope', async () => {
  const d = mcFolder()
  const p = await saves.savePlan(d, 'minecraft')
  const rels = p.entries.filter((e) => !e.dir).map((e) => e.rel).sort()
  assert.ok(rels.includes('Mi Mundo/level.dat') && rels.includes('server.properties') && rels.includes('whitelist.json') && rels.includes('Mi Mundo_nether/DIM-1/region/r.0.0.mca'))
  assert.ok(!rels.some((r) => /server\.jar|eula|logs|otra/.test(r)), 'ni el programa ni los registros ni lo que no es mundo: ' + rels.join(','))
  assert.equal(p.files, rels.length)
  const g = tmp(); W(g, 'Saves/a.sav', 'x'); W(g, 'Server.exe', 'x'); W(g, 'libs/x.dll', 'x'); W(g, 'logs/a.log', 'x'); W(g, 'config/c.cfg', 'cfg'); W(g, 'cache/z', 'z'); W(g, 'Saves/cache/keep.txt', 'k'); W(g, 'paquete.zip', 'z')
  const pg = await saves.savePlan(g, null)
  assert.deepEqual(pg.entries.filter((e) => !e.dir).map((e) => e.rel).sort(), ['Saves/a.sav', 'config/c.cfg'])
  assert.ok(pg.skipped >= 5)
  const small = await saves.savePlan(d, 'minecraft', { maxBytes: 100 }); assert.equal(small.tooBig, true)
  assert.equal((await saves.savePlan(path.join(d, 'no'), 'minecraft')).files, 0)
})

// ───────────── Copias ─────────────
function setup() {
  const dir = mcFolder(); const store = tmp()
  const rec = { id: 'abcdef012345', dir, game: 'minecraft' }
  return { dir, rec, b: new Backups({ dir: store }), store }
}

test('copias: crear, listar (más nueva primero), poda de automáticas y de «previa», borrar, y nombres estrictos', async () => {
  const { rec, b, store } = setup()
  const m = await b.create(rec, { kind: 'manual' })
  assert.match(m.name, /^\d{8}-\d{6}-manual\.tar\.gz$/); assert.ok(m.size > 0); assert.equal(m.files, 6 + 1 + 0)
  for (let i = 0; i < 4; i++) await b.create(rec, { kind: 'auto', keep: 2 })
  let l = await b.list(rec.id)
  assert.equal(l.filter((x) => x.kind === 'auto').length, 2, 'solo se conservan las 2 últimas automáticas'); assert.equal(l.filter((x) => x.kind === 'manual').length, 1, 'las manuales nunca se podan solas')
  assert.ok(l.every((x, i) => i === 0 || l[i - 1].at >= x.at), 'ordenadas de nuevas a viejas')
  assert.equal(b.isBusy(rec.id), null)
  for (const bad of ['../x.tar.gz', 'a.tar.gz', '20240101-000000-manual.tar.gz/..', '20240101-000000-otra.tar.gz', '']) await assert.rejects(b.remove(rec.id, bad), /no existe/, bad)
  await assert.rejects(b.remove(rec.id, '20200101-000000-manual.tar.gz'), /ya no existe/)
  await b.remove(rec.id, m.name); l = await b.list(rec.id); assert.equal(l.length, 2)
  assert.throws(() => b.folder('../x'), /no válido/)
  fs.writeFileSync(path.join(store, rec.id, 'basura.txt'), 'x'); assert.equal((await b.list(rec.id)).length, 2, 'lo que no es una copia no cuenta')
})

test('copias: sin nada que guardar, o con la carpeta demasiado grande, se dice claro y no queda nada; una a la vez; tope de manuales', async () => {
  const b = new Backups({ dir: tmp(), limits: { MAX_MANUAL: 2 } })
  const vacio = { id: '111111111111', dir: tmp(), game: 'minecraft' }
  await assert.rejects(b.create(vacio), /nada que guardar/); assert.deepEqual(await b.list(vacio.id), [])
  const { rec } = setup()
  await b.create(rec); await sleep(5); await b.create(rec)
  await assert.rejects(b.create(rec), /2 copias manuales/)
  const [p1, p2] = [b.create({ ...rec, id: '222222222222' }), b.create({ ...rec, id: '222222222222' })]
  const res = await Promise.allSettled([p1, p2]); assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1, 'la segunda a la vez se rechaza'); assert.match(res.find((r) => r.status === 'rejected').reason.message, /en marcha/)
  assert.equal(b.isBusy('222222222222'), null, 'el candado se suelta siempre')
})

test('copia en caliente: congela el guardado antes de recorrer la carpeta y lo descongela pase lo que pase', async () => {
  const { rec, b } = setup()
  const calls = []
  await b.create(rec, { freeze: async () => { calls.push('freeze') }, thaw: async () => { calls.push('thaw') } })
  assert.deepEqual(calls, ['freeze', 'thaw'])
  calls.length = 0
  await assert.rejects(b.create({ ...rec, dir: tmp() }, { freeze: async () => { calls.push('freeze') }, thaw: async () => { calls.push('thaw') } }), /nada que guardar/)
  assert.deepEqual(calls, ['freeze', 'thaw'], 'aunque falle la copia, se vuelve a permitir guardar')
  calls.length = 0
  const r = await b.create(rec, { freeze: async () => { throw new Error('consola cerrada') }, thaw: async () => { calls.push('thaw') } })
  assert.ok(r.name); assert.deepEqual(calls, [], 'si no se pudo congelar, la copia sigue y no se descongela nada que no se congeló')
})

test('restaurar: vuelve el mundo a como estaba, guarda antes una copia «previa» y se puede deshacer; lo que no es de la copia no se toca', async () => {
  const { dir, rec, b } = setup()
  const orig = await b.create(rec, { kind: 'manual' })
  fs.writeFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'ROTO'); fs.rmSync(path.join(dir, 'Mi Mundo', 'playerdata'), { recursive: true }); W(dir, 'Mi Mundo/nuevo.txt', 'nuevo'); fs.writeFileSync(path.join(dir, 'server.jar'), 'JAR-NUEVO')
  const r = await b.restore(rec, orig.name)
  assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'utf8'), 'dat'); assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'playerdata', 'p.dat'), 'utf8'), 'p')
  assert.ok(!fs.existsSync(path.join(dir, 'Mi Mundo', 'nuevo.txt')), 'lo creado después desaparece (es el estado de la copia)')
  assert.equal(fs.readFileSync(path.join(dir, 'server.jar'), 'utf8'), 'JAR-NUEVO', 'el programa del servidor no es de la copia: no se toca')
  assert.ok(r.top.includes('Mi Mundo'))
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.pchat-')), [], 'no quedan carpetas temporales')
  const l = await b.list(rec.id); const previa = l.find((x) => x.kind === 'previa'); assert.ok(previa, 'se guardó una copia previa')
  await b.restore(rec, previa.name) // deshacer
  assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'nuevo.txt'), 'utf8'), 'nuevo'); assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'utf8'), 'ROTO')
})

test('restaurar una copia dañada o hostil: no se toca NADA de lo que hay', async () => {
  const { dir, rec, b, store } = setup()
  const folder = path.join(store, rec.id); fs.mkdirSync(folder, { recursive: true })
  const corrupta = '20240101-000000-manual.tar.gz'; fs.writeFileSync(path.join(folder, corrupta), 'no es una copia')
  const antes = fs.readFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'utf8')
  await assert.rejects(b.restore(rec, corrupta))
  assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'utf8'), antes)
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.pchat-')), []); assert.equal(b.isBusy(rec.id), null)
  // una copia hecha a mano con una ruta hostil
  const zlib = require('node:zlib')
  const h = Buffer.alloc(512); h.write('../fuera.txt', 0); h.write('0000644\0', 100); h.write('00000000003\0', 124); h.fill(0x20, 148, 156); h.write('0', 156); let sum = 0; for (const x of h) sum += x; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  const hostil = '20240102-000000-manual.tar.gz'
  fs.writeFileSync(path.join(folder, hostil), zlib.gzipSync(Buffer.concat([h, Buffer.from('mal').subarray(0, 3), Buffer.alloc(509), Buffer.alloc(1024)])))
  await assert.rejects(b.restore(rec, hostil), /no es válida/)
  assert.ok(!fs.existsSync(path.join(path.dirname(dir), 'fuera.txt')))
  assert.equal(fs.readFileSync(path.join(dir, 'Mi Mundo', 'level.dat'), 'utf8'), antes)
  await assert.rejects(b.restore(rec, '../../etc/passwd'), /no existe/)
})

test('wipe borra las copias de un servidor; remove no sale de su carpeta', async () => {
  const { rec, b, store } = setup()
  await b.create(rec); assert.ok(fs.existsSync(path.join(store, rec.id)))
  await b.wipe(rec.id); assert.ok(!fs.existsSync(path.join(store, rec.id)))
  await assert.rejects(b.wipe('../..'), /no válido/)
})

test('BackupError es un Error con mensaje para la persona', () => { assert.ok(new BackupError('x') instanceof Error) })
