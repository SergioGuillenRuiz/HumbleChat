'use strict'
// Plantillas de juego (src/core/games/terraria.js y factorio.js) y la caja de herramientas común (optkit.js): lo que entienden de la consola, lo que
// escriben en la configuración, sus opciones y listas, y que un nombre hostil no pueda colar una orden. Y el ciclo completo con el gestor real, con
// procesos y puertos REALES (los servidores falsos de src/core/games/fake.js hablan con los mismos formatos).
// NO se prueban con los servidores reales de los juegos (aquí no están): los formatos salen de su documentación y de registros reales.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const kit = require('../src/core/games/optkit')
const terraria = require('../src/core/games/terraria')
const factorio = require('../src/core/games/factorio')
const mc = require('../src/core/games/minecraft')
const fake = require('../src/core/games/fake')
const saves = require('../src/core/gamesaves')
const { GameHost } = require('../src/core/gamehost')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-tpl-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what); await sleep(25) } }
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const read = (f) => fs.readFileSync(f, 'utf8')
const canListen = (p) => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, '127.0.0.1', () => s.close(() => r(true))) })
/** Un puerto y los 3 siguientes libres, entre 20000 y 30000: el sistema reparte los efímeros (49152+ en Windows, 32768+ en Linux) en orden y otra prueba en paralelo podría ocupar el «siguiente». */
async function freeRun() { for (let i = 0; i < 200; i++) { const p = 20000 + Math.floor(Math.random() * 10000); if ((await Promise.all([0, 1, 2, 3].map((k) => canListen(p + k)))).every(Boolean)) return p } throw new Error('sin puertos libres en el rango de pruebas') }
const join = async (port, name) => { const c = net.connect({ host: '127.0.0.1', port }); await new Promise((r) => c.once('connect', r)); c.write(`hello ${name}\n`); c.on('error', () => {}); return c }

// ───────────── optkit ─────────────
test('optkit.plan: valida TODO antes de dejar pasar nada (tipos, rangos, enums, opciones desconocidas) y limpia los textos', () => {
  const defs = [
    { k: 'a', label: 'A', t: 'bool', def: true, yes: '1', no: '0' }, { k: 'n', label: 'N', t: 'int', def: 5, min: 1, max: 9 },
    { k: 'e', label: 'E', t: 'enum', def: 'x', values: [['x', 'X'], ['y', 'Y']] }, { k: 't', label: 'T', t: 'text', def: '', max: 6 }
  ]
  assert.deepEqual([...kit.plan(defs, { a: false, n: 3, e: 'y', t: 'hola\nmundo\\!' })], [['a', '0'], ['n', '3'], ['e', 'y'], ['t', 'hola m']])
  for (const bad of [{ zz: 1 }, { a: 'sí' }, { n: 10 }, { n: 2.5 }, { n: '3' }, { e: 'q' }, { e: 5 }, { t: 5 }, null, [], 'x', { __proto__: { a: 1 }, n: 99 }]) assert.throws(() => kit.plan(defs, bad), /Datos|opción|va de|Valor/, JSON.stringify(bad))
  assert.throws(() => kit.plan(defs, { a: true, n: 99 }), /va de 1 a 9/, 'una mala invalida el lote entero')
  const d = kit.describe(defs, (k) => ({ a: '0', n: '77', e: 'zzz', t: 'abcdefghij' })[k])
  assert.deepEqual(d.map((x) => x.value), [false, 9, 'x', 'abcdef'], 'lo guardado se acota y lo que no vale vuelve al de fábrica')
})

test('optkit.writeKv conserva comentarios, orden y lo que no se toca; readJson no pisa lo que no entiende', () => {
  const d = tmp(); const f = path.join(d, 'c.txt')
  fs.writeFileSync(f, '# mío\nport=1\n\nclave rara=3\nmotd=hola=mundo\n')
  kit.writeKv(f, new Map([['port', '7777'], ['nuevo', 'x']]))
  assert.equal(read(f), '# mío\nport=7777\n\nclave rara=3\nmotd=hola=mundo\nnuevo=x\n')
  assert.equal(kit.readKv(f).get('motd'), 'hola=mundo')
  const g = path.join(d, 'nuevo.txt'); kit.writeKv(g, new Map([['a', '1']]), { header: '# cabecera' }); assert.equal(read(g), '# cabecera\na=1\n')
  const j = path.join(d, 's.json')
  assert.deepEqual(kit.readJson(j), {}, 'sin archivo: vacío')
  fs.writeFileSync(j, '{ roto'); assert.throws(() => kit.readJson(j), /no es un JSON válido/)
  fs.writeFileSync(j, '[1]'); assert.throws(() => kit.readJson(j), /formato/)
  assert.equal(read(j), '[1]', 'no se tocó')
  assert.deepEqual(kit.readNameList(path.join(d, 'no.json'), { nameRe: /^\w+$/ }), [])
  fs.writeFileSync(j, JSON.stringify(['Ana', { username: 'Beto', reason: 'x\ny' }, { name: 'a b' }, 5, null, 'rm -rf']))
  assert.deepEqual(kit.readNameList(j, { nameRe: /^\w+$/ }), [{ name: 'Ana', reason: '' }, { name: 'Beto', reason: 'x y' }], 'solo nombres que valen')
})

// ───────────── Terraria ─────────────
test('terraria.parseLine: lo que dice la consola; el «:» pegado delante no estorba y una frase de chat no se hace pasar por un jugador', () => {
  assert.deepEqual(terraria.parseLine('Server started'), { e: 'ready' })
  assert.deepEqual(terraria.parseLine(': Server started'), { e: 'ready' })
  assert.deepEqual(terraria.parseLine('Ana has joined.'), { e: 'join', name: 'Ana' })
  assert.deepEqual(terraria.parseLine(': : Ana María has joined.'), { e: 'join', name: 'Ana María' }, 'nombres con espacios')
  assert.deepEqual(terraria.parseLine('Ana has left.'), { e: 'leave', name: 'Ana' })
  assert.equal(terraria.parseLine('<Ana> Beto has joined.'), null, 'el chat lleva «<nombre>» delante')
  assert.equal(terraria.parseLine('Ana has joined the party'), null)
  assert.equal(terraria.parseLine('127.0.0.1:5000 is connecting...'), null)
  assert.equal(terraria.parseLine(''), null); assert.equal(terraria.parseLine(undefined), null)
  assert.equal(terraria.parseLine('x'.repeat(40) + ' has joined.'), null, 'un nombre de más de 20 caracteres no es de Terraria')
})

test('terraria.before: fija puerto, jugadores y sin UPnP, pide crear un mundo si no hay ninguno y conserva lo de la persona', () => {
  const d = tmp()
  terraria.before({ port: 7788, maxPlayers: 6, name: 'Nuestro mundo!' }, { dir: d })
  const c = kit.readKv(path.join(d, 'serverconfig.txt'))
  assert.equal(c.get('port'), '7788'); assert.equal(c.get('maxplayers'), '6'); assert.equal(c.get('upnp'), '0')
  assert.equal(c.get('autocreate'), '2'); assert.equal(c.get('worldname'), 'Nuestro mundo'); assert.equal(c.get('worldpath'), path.join(d, 'Worlds')); assert.equal(c.get('world'), path.join(d, 'Worlds', 'Nuestro mundo.wld'))
  assert.ok(fs.statSync(path.join(d, 'Worlds')).isDirectory())
  // una segunda vez: lo que escribió Pchat se respeta, y el puerto sí se actualiza
  terraria.before({ port: 7799, maxPlayers: 6, name: 'otro' }, { dir: d })
  assert.equal(kit.readKv(path.join(d, 'serverconfig.txt')).get('world'), path.join(d, 'Worlds', 'Nuestro mundo.wld')); assert.equal(kit.readKv(path.join(d, 'serverconfig.txt')).get('port'), '7799')
  // la persona ya tenía su configuración: se conserva todo salvo lo que Pchat fija
  const e = tmp(); const w = path.join(e, 'mundo.wld'); fs.writeFileSync(w, 'x')
  fs.writeFileSync(path.join(e, 'serverconfig.txt'), `# mi config\nworld=${w}\npassword=secreto\nmotd=Hola\nport=1\nupnp=1\nmaxplayers=200\nsecure=0\n`)
  terraria.before({ port: 7777, maxPlayers: 8, name: 'x' }, { dir: e })
  const k = kit.readKv(path.join(e, 'serverconfig.txt'))
  assert.equal(k.get('password'), 'secreto'); assert.equal(k.get('motd'), 'Hola'); assert.equal(k.get('secure'), '0'); assert.equal(k.get('world'), w)
  assert.equal(k.get('port'), '7777'); assert.equal(k.get('upnp'), '0'); assert.equal(k.get('maxplayers'), '8'); assert.ok(!k.has('autocreate'), 'el mundo existe: no se crea otro')
  assert.match(read(path.join(e, 'serverconfig.txt')), /^# mi config$/m)
  // un mundo que aún no existe se crea (si no, el servidor preguntaría por consola y se quedaría esperando)
  const f = tmp(); fs.writeFileSync(path.join(f, 'serverconfig.txt'), `world=${path.join(f, 'Nuevo.wld')}\n`)
  terraria.before({ port: 7777, maxPlayers: 8, name: 'x' }, { dir: f }); assert.equal(kit.readKv(path.join(f, 'serverconfig.txt')).get('autocreate'), '2')
  // si la persona ya dijo dónde van los mundos, se respeta
  const g = tmp(); const wp = path.join(g, 'misMundos'); fs.writeFileSync(path.join(g, 'serverconfig.txt'), `worldpath=${wp}\n`)
  terraria.before({ port: 7777, maxPlayers: 8, name: 'Casa' }, { dir: g }); assert.equal(kit.readKv(path.join(g, 'serverconfig.txt')).get('world'), path.join(wp, 'Casa.wld')); assert.ok(fs.existsSync(wp))
  assert.equal(terraria.worldName('../../x/..\\y'), 'xy', 'un nombre de mundo no puede salirse de la carpeta')
})

test('terraria.args: -config serverconfig.txt, salvo que la persona ya haya puesto el suyo', () => {
  assert.deepEqual(terraria.args({ args: [] }), ['-config', 'serverconfig.txt'])
  assert.deepEqual(terraria.args({ args: ['-world', 'x'] }), ['-config', 'serverconfig.txt'])
  assert.deepEqual(terraria.args({ args: ['-config', 'otro.txt'] }), [])
  assert.deepEqual(terraria.args({}), ['-config', 'serverconfig.txt'])
})

test('terraria: opciones (todo o nada, tipos y rangos) y órdenes de administración sin colar nada', () => {
  const d = tmp()
  const o0 = terraria.readOptions(d); assert.equal(o0.find((x) => x.k === 'secure').value, true); assert.equal(o0.find((x) => x.k === 'npcstream').value, 15)
  terraria.writeOptions(d, { password: 'abc', secure: false, npcstream: 30, difficulty: '1', motd: 'Hola\nmundo' })
  const c = kit.readKv(path.join(d, 'serverconfig.txt')); assert.equal(c.get('password'), 'abc'); assert.equal(c.get('secure'), '0'); assert.equal(c.get('npcstream'), '30'); assert.equal(c.get('difficulty'), '1'); assert.equal(c.get('motd'), 'Hola mundo')
  const antes = read(path.join(d, 'serverconfig.txt'))
  for (const bad of [{ npcstream: 99 }, { secure: 1 }, { difficulty: '9' }, { port: 1 }, { password: 7 }, { secure: true, npcstream: -1 }]) assert.throws(() => terraria.writeOptions(d, bad))
  assert.equal(read(path.join(d, 'serverconfig.txt')), antes, 'un cambio que no vale no toca nada')
  assert.equal(terraria.readOptions(d).find((x) => x.k === 'secure').value, false)
  assert.equal(terraria.adminCommand('kick', 'Ana María'), 'kick Ana María'); assert.equal(terraria.adminCommand('ban', 'Ana'), 'ban Ana')
  for (const [a, n] of [['kick', 'a\nexit'], ['kick', ''], ['kick', '<Ana'], ['kick', 'x'.repeat(21)], ['kick', 'a"b'], ['__proto__', 'Ana'], ['op', 'Ana'], ['kick', 5], ['ban', 'a\\b']]) assert.throws(() => terraria.adminCommand(a, n), /nombre|existe/, `${a} ${n}`)
  assert.equal(terraria.ADMIN.lists.length, 0); assert.ok(Object.isFrozen(terraria.ADMIN) && Object.isFrozen(terraria.ADMIN.online[0]))
})

// ───────────── Factorio ─────────────
test('factorio.parseLine: entradas y salidas con o sin fecha; el chat no puede fingirlas', () => {
  assert.deepEqual(factorio.parseLine('2024-05-01 12:00:00 [JOIN] Ana joined the game'), { e: 'join', name: 'Ana' })
  assert.deepEqual(factorio.parseLine('[JOIN] Ana_2 joined the game'), { e: 'join', name: 'Ana_2' })
  assert.deepEqual(factorio.parseLine('2024-05-01 12:05:00 [LEAVE] Ana left the game'), { e: 'leave', name: 'Ana' })
  assert.deepEqual(factorio.parseLine('   2.345 Info ServerMultiplayerManager.cpp:806: Hosting game at IP ADDR:({0.0.0.0:34197})'), { e: 'ready' })
  assert.equal(factorio.parseLine('2024-05-01 12:00:00 [CHAT] Ana: [JOIN] Beto joined the game'), null, 'una frase de chat no es una entrada')
  assert.equal(factorio.parseLine('2024-05-01 12:00:00 [CHAT] Ana: hola'), null)
  assert.equal(factorio.parseLine('[JOIN] Ana Banana joined the game'), null, 'los nombres de Factorio no llevan espacios')
  assert.equal(factorio.parseLine(''), null)
})

test('factorio.before: sin mapa guardado no arranca (y lo dice); con mapa prepara un servidor PRIVADO y no pisa lo que no entiende', () => {
  const d = tmp()
  assert.throws(() => factorio.before({ port: 34197, maxPlayers: 5, name: 'x', args: [] }, { dir: d }), /ningún mapa guardado/)
  assert.ok(!fs.existsSync(path.join(d, 'server-settings.json')), 'sin mapa, no se toca nada')
  fs.mkdirSync(path.join(d, 'saves')); fs.writeFileSync(path.join(d, 'saves', 'mapa.zip'), 'zip')
  fs.mkdirSync(path.join(d, 'data')); fs.writeFileSync(path.join(d, 'data', 'server-settings.example.json'), JSON.stringify({ name: 'Name of the game as it will appear in the game listing', description: 'ej', visibility: { public: true, lan: true }, max_players: 0, game_password: '', _comment: 'x' }))
  factorio.before({ port: 34197, maxPlayers: 5, name: 'Mi fábrica', args: [] }, { dir: d })
  const s = JSON.parse(read(path.join(d, 'server-settings.json')))
  assert.deepEqual(s.visibility, { public: false, lan: false }, 'ni lista pública ni red local, aunque el ejemplo dijera que sí')
  assert.equal(s.max_players, 5); assert.equal(s.name, 'Mi fábrica'); assert.equal(s.description, 'ej')
  // la persona ya tenía el suyo: se conserva (menos lo fijo)
  fs.writeFileSync(path.join(d, 'server-settings.json'), JSON.stringify({ name: 'Mío', game_password: 'x', visibility: { public: true, steam: true }, max_players: 50 }))
  factorio.before({ port: 34197, maxPlayers: 5, name: 'otro', args: [] }, { dir: d })
  const t = JSON.parse(read(path.join(d, 'server-settings.json')))
  assert.equal(t.name, 'Mío'); assert.equal(t.game_password, 'x'); assert.deepEqual(t.visibility, { public: false, steam: true, lan: false }); assert.equal(t.max_players, 5)
  // un JSON roto NO se pisa
  fs.writeFileSync(path.join(d, 'server-settings.json'), '{ roto')
  assert.throws(() => factorio.before({ port: 34197, maxPlayers: 5, name: 'x', args: [] }, { dir: d }), /no es un JSON válido/)
  assert.equal(read(path.join(d, 'server-settings.json')), '{ roto')
  // si la persona pone su propia forma de arrancar, no se le exige un mapa en saves/
  const e = tmp(); factorio.before({ port: 34197, maxPlayers: 5, name: 'x', args: ['--start-server', 'mio.zip'] }, { dir: e })
  assert.ok(fs.existsSync(path.join(e, 'server-settings.json')))
})

test('factorio.args: añade lo que falta y respeta lo que la persona ya puso', () => {
  assert.deepEqual(factorio.args({ port: 34200, args: [] }), ['--start-server-load-latest', '--port', '34200', '--server-settings', 'server-settings.json'])
  assert.deepEqual(factorio.args({ port: 34200, args: ['--start-server', 'x.zip', '--port', '1'] }), ['--server-settings', 'server-settings.json'])
  assert.deepEqual(factorio.args({ port: 34200, args: ['--server-settings', 'otro.json'] }), ['--start-server-load-latest', '--port', '34200'])
})

test('factorio: opciones en JSON (conserva el resto), listas del propio servidor y órdenes sin colar nada', () => {
  const d = tmp()
  fs.writeFileSync(path.join(d, 'server-settings.json'), JSON.stringify({ name: 'N', visibility: { public: false }, extra: [1, 2], allow_commands: 'admins-only', autosave_interval: 10 }))
  const o = factorio.readOptions(d); assert.equal(o.find((x) => x.k === 'allow_commands').value, 'admins-only'); assert.equal(o.find((x) => x.k === 'autosave_interval').value, 10); assert.equal(o.find((x) => x.k === 'name').value, 'N')
  factorio.writeOptions(d, { autosave_interval: 5, game_password: 'p', allow_commands: 'false', only_admins_can_pause_the_game: false })
  const s = JSON.parse(read(path.join(d, 'server-settings.json')))
  assert.equal(s.autosave_interval, 5); assert.equal(s.game_password, 'p'); assert.equal(s.allow_commands, 'false'); assert.equal(s.only_admins_can_pause_the_game, false)
  assert.deepEqual(s.extra, [1, 2]); assert.deepEqual(s.visibility, { public: false }); assert.equal(typeof s.autosave_interval, 'number')
  const antes = read(path.join(d, 'server-settings.json'))
  for (const bad of [{ autosave_interval: 0 }, { allow_commands: 'sí' }, { visibility: 'x' }, { name: 5 }, { afk_autokick_interval: 1.5 }]) assert.throws(() => factorio.writeOptions(d, bad))
  assert.equal(read(path.join(d, 'server-settings.json')), antes)
  fs.writeFileSync(path.join(d, 'server-adminlist.json'), JSON.stringify(['Ana', 'Beto', 'mal nombre!']))
  fs.writeFileSync(path.join(d, 'server-banlist.json'), JSON.stringify([{ username: 'Troll', reason: 'spam\n' }, 'Otro']))
  assert.deepEqual(factorio.readLists(d), { admins: ['Ana', 'Beto'], banned: [{ name: 'Troll', reason: 'spam ' }, { name: 'Otro', reason: '' }] })
  fs.writeFileSync(path.join(d, 'server-adminlist.json'), 'no es json'); assert.deepEqual(factorio.readLists(d).admins, [])
  assert.equal(factorio.adminCommand('kick', 'Ana'), '/kick Ana'); assert.equal(factorio.adminCommand('ban', 'Ana'), '/ban Ana'); assert.equal(factorio.adminCommand('pardon', 'Ana'), '/unban Ana')
  assert.equal(factorio.adminCommand('op', 'Ana'), '/promote Ana'); assert.equal(factorio.adminCommand('deop', 'Ana'), '/demote Ana')
  for (const [a, n] of [['kick', 'a b'], ['kick', 'a\n/c game.print(1)'], ['kick', ''], ['kick', '/c x'], ['wl-add', 'Ana'], ['__proto__', 'Ana'], ['kick', 'x'.repeat(61)]]) assert.throws(() => factorio.adminCommand(a, n), /nombre|existe/, `${a} ${n}`)
})

test('las plantillas de Minecraft, Terraria y Factorio describen sus acciones con ids que su `adminCommand` conoce (la interfaz no inventa ninguno)', () => {
  for (const t of [mc, terraria, factorio]) {
    const ids = new Set()
    for (const x of t.ADMIN.online) { ids.add(x.id); if (x.undo) ids.add(x.undo.id) }
    for (const l of t.ADMIN.lists) { ids.add(l.add); ids.add(l.remove) }
    for (const id of ids) assert.doesNotThrow(() => t.adminCommand(id, 'Ana'), `${t.id}: ${id}`)
    for (const x of t.ADMIN.online) assert.ok(x.label && x.icon, `${t.id}: ${x.id}`)
    new RegExp(t.ADMIN.nameRe); assert.ok(t.ADMIN.nameHint)
    for (const q of t.CAPS.quick) assert.ok(q.cmd && q.label && q.icon)
    assert.ok(t.CAPS.maxPlayers && t.CAPS.relocatable)
  }
})

// ───────────── Copias: qué se guarda de cada juego ─────────────
test('copias de Terraria y Factorio: solo la partida (mundos, mapas y listas), nunca el programa del juego', async () => {
  const t = tmp()
  fs.mkdirSync(path.join(t, 'Worlds')); fs.writeFileSync(path.join(t, 'Worlds', 'a.wld'), 'mundo'); fs.writeFileSync(path.join(t, 'Worlds', 'a.wld.bak'), 'bak')
  fs.mkdirSync(path.join(t, 'Content')); fs.writeFileSync(path.join(t, 'Content', 'enorme.xnb'), 'x'.repeat(5000)); fs.writeFileSync(path.join(t, 'serverconfig.txt'), 'port=1'); fs.writeFileSync(path.join(t, 'TerrariaServer.exe'), 'x')
  const pt = await saves.savePlan(t, 'terraria'); const rt = pt.entries.map((e) => e.rel).sort()
  assert.deepEqual(rt, ['Worlds', 'Worlds/a.wld', 'Worlds/a.wld.bak', 'serverconfig.txt'])
  assert.deepEqual((await saves.worlds(t, 'terraria')).map((w) => w.rel), ['Worlds'])
  const f = tmp()
  fs.mkdirSync(path.join(f, 'saves')); fs.writeFileSync(path.join(f, 'saves', 'mapa.zip'), 'zipzip'); fs.mkdirSync(path.join(f, 'data')); fs.writeFileSync(path.join(f, 'data', 'base.lua'), 'x'.repeat(4000))
  fs.mkdirSync(path.join(f, 'bin')); fs.writeFileSync(path.join(f, 'bin', 'factorio'), 'x'); fs.writeFileSync(path.join(f, 'server-settings.json'), '{}'); fs.writeFileSync(path.join(f, 'server-adminlist.json'), '[]'); fs.writeFileSync(path.join(f, 'otra.zip'), 'no')
  const pf = await saves.savePlan(f, 'factorio'); assert.deepEqual(pf.entries.map((e) => e.rel).sort(), ['saves', 'saves/mapa.zip', 'server-adminlist.json', 'server-settings.json'], 'los mapas son .zip y SÍ entran; el juego (bin, data) no')
  assert.deepEqual((await saves.worlds(f, 'factorio')).map((w) => w.rel), ['saves'])
})

// ───────────── Con el gestor real, procesos y puertos de verdad ─────────────
const LIM = { START_MS: 8000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 150, POLICY_MS: 100, MIN_MS: 400, RESTART_MS: 100 }
const stopAll = (h) => h.shutdown().catch(() => {})
function mkHost() { return new GameHost({ dir: tmp(), hooks: { minecraft: fake, terraria: fake.terraria, factorio: fake.factorio }, limits: LIM }) }

test('Terraria con el gestor: se enciende, cuenta jugadores por la consola, expulsa, y se apaga con «exit»; escribe su configuración', async () => {
  const h = mkHost(); const d = tmp(); const exe = path.join(d, process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'); fs.writeFileSync(exe, 'x')
  const port = await freePort()
  try {
    const v = await h.create({ name: 'Mi Terraria', dir: d, file: exe, kind: 'exe', game: 'terraria', port, maxPlayers: 4 })
    assert.equal(v.gameName, 'Terraria'); assert.equal(v.caps.players, true); assert.equal(v.caps.maxPlayers, true); assert.equal(v.caps.count, false); assert.equal(v.caps.options, true); assert.equal(v.caps.hot, true)
    assert.equal(v.caps.admin.lists.length, 0); assert.deepEqual(v.caps.admin.online.map((x) => x.id), ['kick', 'ban']); assert.equal(v.max, 4)
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido')
    const cfg = kit.readKv(path.join(d, 'serverconfig.txt')); assert.equal(cfg.get('port'), String(port)); assert.equal(cfg.get('maxplayers'), '4'); assert.equal(cfg.get('upnp'), '0')
    const a = await join(port, 'Ana María'); const b = await join(port, 'Beto')
    await until(() => h.view(v.id).players.length === 2, 4000, 'dos jugadores')
    assert.deepEqual(h.playersInfo(v.id).online.sort(), ['Ana María', 'Beto']); assert.equal(h.playersInfo(v.id).live, true)
    h.playerAction(v.id, 'kick', 'Beto'); await until(() => h.view(v.id).players.length === 1, 4000, 'Beto fuera')
    assert.ok(h.logs(v.id).includes('› kick Beto')); assert.deepEqual(h.view(v.id).players, ['Ana María'])
    assert.throws(() => h.playerAction(v.id, 'kick', 'x\nexit'), /nombre/); assert.throws(() => h.playerAction(v.id, 'op', 'Ana'), /existe/)
    h.setOptions(v.id, { motd: 'Hola' }); assert.equal(kit.readKv(path.join(d, 'serverconfig.txt')).get('motd'), 'Hola')
    a.destroy(); b.destroy()
    assert.equal((await h.stop(v.id)).status, 'stopped')
    assert.ok(h.logs(v.id).some((l) => /World saved/.test(l)), 'se apagó con «exit» (guarda el mundo)')
    assert.ok(fs.existsSync(exe), 'sus archivos siguen donde estaban')
  } finally { await stopAll(h) }
})

test('Terraria con el puerto ocupado: Pchat elige otro, lo escribe en su configuración y lo avisa', async () => {
  const h = mkHost(); const d = tmp(); const exe = path.join(d, process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'); fs.writeFileSync(exe, 'x')
  const port = await freeRun()
  const blocker = net.createServer(); await new Promise((r) => blocker.listen(port, '127.0.0.1', r))
  try {
    const v = await h.create({ name: 'T', dir: d, file: exe, kind: 'exe', game: 'terraria', port })
    // si no se enciende, el mensaje trae el estado y el registro (en CI de Windows no se puede mirar a mano)
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido').catch((e) => { const w = h.view(v.id); throw new Error(`${e.message} · estado=${w.status} puerto=${w.port} (pedido ${port}) error=${w.error || '-'} nota=${w.note || '-'} · registro: ${h.logs(v.id).slice(-8).join(' | ')}`) })
    const now = h.view(v.id); assert.notEqual(now.port, port); assert.match(now.note, new RegExp(`${port}.*${now.port}`))
    assert.equal(kit.readKv(path.join(d, 'serverconfig.txt')).get('port'), String(now.port))
  } finally { blocker.close(); await stopAll(h) }
})

test('Factorio con el gestor: sin mapa no arranca y dice por qué; con mapa se enciende y las listas dan la vuelta (hacer admin, vetar, perdonar)', async () => {
  const h = mkHost(); const d = tmp(); const exe = path.join(d, process.platform === 'win32' ? 'factorio.exe' : 'factorio'); fs.writeFileSync(exe, 'x')
  const port = await freePort()
  try {
    const v = await h.create({ name: 'Fábrica', dir: d, file: exe, kind: 'exe', game: 'factorio', port, maxPlayers: 6 })
    await until(() => h.view(v.id).status === 'error', 8000, 'error por falta de mapa')
    assert.match(h.view(v.id).error, /ningún mapa guardado/)
    fs.mkdirSync(path.join(d, 'saves')); fs.writeFileSync(path.join(d, 'saves', 'mapa.zip'), 'zip')
    await h.start(v.id); await until(() => h.view(v.id).status === 'running', 8000, 'encendido')
    assert.equal(JSON.parse(read(path.join(d, 'server-settings.json'))).max_players, 6)
    assert.deepEqual(JSON.parse(read(path.join(d, 'server-settings.json'))).visibility, { public: false, lan: false })
    const a = await join(port, 'Ana'); const b = await join(port, 'Beto')
    await until(() => h.view(v.id).players.length === 2, 4000, 'dos jugadores')
    h.playerAction(v.id, 'op', 'Ana'); await until(() => h.playersInfo(v.id).admins.includes('Ana'), 4000, 'Ana es administradora')
    h.playerAction(v.id, 'ban', 'Beto'); await until(() => h.playersInfo(v.id).banned.some((x) => x.name === 'Beto'), 4000, 'Beto vetado'); await until(() => h.view(v.id).players.length === 1, 4000, 'Beto fuera')
    h.playerAction(v.id, 'pardon', 'Beto'); await until(() => h.playersInfo(v.id).banned.length === 0, 4000, 'Beto perdonado')
    h.playerAction(v.id, 'deop', 'Ana'); await until(() => h.playersInfo(v.id).admins.length === 0, 4000, 'Ana ya no es administradora')
    h.command(v.id, '/players online'); await until(() => h.logs(v.id).some((l) => /Online players \(1\)/.test(l)), 4000, 'la barra «/» llega tal cual')
    a.destroy(); b.destroy()
    assert.equal((await h.stop(v.id)).status, 'stopped'); assert.equal(h.view(v.id).error, null)
  } finally { await stopAll(h) }
})

test('un juego SIN plantilla sigue como antes: sin pestaña de jugadores ni opciones, y la barra «/» de sus órdenes no se toca', async () => {
  const h = new GameHost({ dir: tmp(), hooks: { minecraft: fake, terraria: fake.terraria }, limits: LIM })
  const d = tmp(); fs.writeFileSync(path.join(d, 'start.cmd'), 'x')
  const v = await h.create({ name: 'otro', dir: d, file: path.join(d, 'start.cmd'), kind: 'script', game: 'valheim', port: await freePort(), start: false })
  assert.equal(v.caps.players, false); assert.equal(v.caps.admin, null); assert.equal(v.caps.maxPlayers, false); assert.equal(v.max, 0)
  assert.equal(h.playersInfo(v.id), null)
  assert.equal(h.games().find((g) => g.id === 'terraria').template, true); assert.equal(h.games().find((g) => g.id === 'valheim').template, false)
  assert.equal(h.games().find((g) => g.id === 'minecraft').maxPlayers, true)
  await stopAll(h)
})
