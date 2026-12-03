'use strict'
// Servidores de juego integrados: el proveedor de Minecraft (src/core/games/minecraft.js) y el gestor (src/core/gamehost.js).
// El gestor se prueba con procesos REALES (el servidor falso de src/core/games/fake.js habla como la consola de Minecraft) y puertos reales;
// el proveedor, con un «Mojang» de mentira (sin red) y un servidor de «Server List Ping» hecho a mano.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const mc = require('../src/core/games/minecraft')
const fake = require('../src/core/games/fake')
const { GameHost, tighten, LIMITS, defaultRamMb, friendly } = require('../src/core/gamehost')
const { DownloadError } = require('../src/core/download')

// Cada proceso de prueba parte de su propio puerto: varios archivos de prueba corren a la vez y no deben pelearse por el 25565
process.env.HUMBLECHAT_FAKE_GAME_PORT = String(20000 + Math.floor(Math.random() * 20000) * 1)
const BASE = Number(process.env.HUMBLECHAT_FAKE_GAME_PORT)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-games-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what)
    await sleep(25)
  }
}

// ───────────── Proveedor de Minecraft ─────────────
const SHA1 = 'a'.repeat(40)
function mojang({ meta = {}, manifest = {} } = {}) {
  const seen = []
  const getJson = async (url, o) => {
    seen.push([url, o?.allowHost])
    if (url === 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json') {
      return { latest: { release: '1.21.4', snapshot: '25w01a' }, versions: [{ id: '25w01a', type: 'snapshot', url: 'https://piston-meta.mojang.com/s' }, { id: '1.21.4', type: 'release', url: 'https://piston-meta.mojang.com/v/1.21.4.json' }, { id: '1.20.1', type: 'release', url: 'https://piston-meta.mojang.com/v/1.20.1.json' }], ...manifest }
    }
    if (url.endsWith('/1.21.4.json')) return { downloads: { server: { url: 'https://piston-data.mojang.com/v1/objects/x/server.jar', sha1: SHA1, size: 1234 } }, javaVersion: { majorVersion: 21 }, ...meta }
    if (url.endsWith('/1.20.1.json')) return { downloads: { server: { url: 'https://piston-data.mojang.com/v1/objects/y/server.jar', sha1: 'b'.repeat(40), size: 99 } }, javaVersion: { majorVersion: 17 } }
    throw new Error('url inesperada ' + url)
  }
  return { getJson, seen }
}

test('minecraft.resolve: última versión estable (no las instantáneas), huella, tamaño y Java que pide', async () => {
  const { getJson, seen } = mojang()
  const r = await mc.resolve('latest', { getJson })
  assert.deepEqual(r, { id: '1.21.4', url: 'https://piston-data.mojang.com/v1/objects/x/server.jar', sha1: SHA1, size: 1234, java: 21 })
  assert.ok(seen.every(([, allow]) => allow.includes('piston-meta.mojang.com')), 'siempre con la lista de servidores de Mojang')
  assert.equal((await mc.resolve('1.20.1', { getJson })).java, 17)
  await assert.rejects(mc.resolve('25w01a', { getJson }), /no existe o no es una versión estable/)
  await assert.rejects(mc.resolve('9.9.9', { getJson }), /no existe/)
})

test('minecraft.resolve: sin huella válida o sin servidor para esa versión, error (nada se descarga a ciegas)', async () => {
  await assert.rejects(mc.resolve('latest', mojang({ meta: { downloads: { server: { url: 'https://piston-data.mojang.com/x', sha1: 'zz', size: 5 } } } })), /no ofrece servidor/)
  await assert.rejects(mc.resolve('latest', mojang({ meta: { downloads: {} } })), /no ofrece servidor/)
  await assert.rejects(mc.resolve('latest', mojang({ manifest: { versions: [] } })), /No he podido ver las versiones/)
})

test('minecraft.isVersion', () => {
  for (const v of ['1.21.4', '1.20', '24w14a', '1.8.9']) assert.equal(mc.isVersion(v), true, v)
  for (const v of ['', '../../x', '1.21; rm -rf /', 'a'.repeat(40), null, 7]) assert.equal(mc.isVersion(v), false, String(v))
})

test('minecraft.prepare: baja el jar CON la huella y la lista de Mojang; el EULA solo se escribe si la persona lo aceptó', async () => {
  const dir = tmp(); const calls = []
  const dl = async (url, dest, o) => { calls.push({ url, o }); fs.writeFileSync(dest, 'jar') }
  const steps = []
  const r = await mc.prepare({ version: 'latest', eula: true }, { dir, onStep: (s) => steps.push(s), dl, getJson: mojang().getJson })
  assert.deepEqual(r, { version: '1.21.4', java: 21 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].o.sha1, SHA1); assert.equal(calls[0].o.size, 1234)
  assert.deepEqual(calls[0].o.allowHost, mc.ALLOW)
  assert.match(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8'), /^eula=true$/m)
  assert.ok(steps.some((s) => s.step === 'game' && s.version === '1.21.4'))

  const dir2 = tmp(); let touched = false
  await assert.rejects(mc.prepare({ version: 'latest', eula: false }, { dir: dir2, dl: async () => { touched = true }, getJson: mojang().getJson }), /EULA/)
  await assert.rejects(mc.prepare({ version: 'latest' }, { dir: dir2, dl: async () => { touched = true }, getJson: mojang().getJson }), /EULA/)
  assert.equal(touched, false, 'sin aceptar el EULA ni se descarga')
  assert.equal(fs.existsSync(path.join(dir2, 'eula.txt')), false)
})

test('minecraft.writeProperties: fija server-ip=127.0.0.1, el puerto y sin consola remota, aunque el archivo diga otra cosa; conserva lo demás', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'server.properties'), '#Minecraft server properties\nserver-ip=0.0.0.0\nserver-port=1\nenable-rcon=true\nrcon.password=hola\ndifficulty=hard\nmax-players=3\nlevel-name=mi mundo\n')
  mc.writeProperties(dir, { port: 25570, maxPlayers: 0, motd: 'Hola\nmundo \\u00a7' })
  const p = Object.fromEntries(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/=(.*)/s).slice(0, 2)))
  assert.equal(p['server-ip'], '127.0.0.1')
  assert.equal(p['server-port'], '25570')
  assert.equal(p['enable-rcon'], 'false')
  assert.equal(p['enable-query'], 'false')
  assert.equal(p.difficulty, 'hard'); assert.equal(p['level-name'], 'mi mundo'); assert.equal(p['max-players'], '3')
  assert.ok(!p.motd.includes('\n'))
  mc.writeProperties(dir, { port: 25571, maxPlayers: 12 })
  assert.match(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8'), /^max-players=12$/m)
})

test('minecraft.launch: argumentos en lista (sin shell), memoria acotada y dentro de la carpeta del servidor', () => {
  const dir = tmp()
  const l = mc.launch({ ramMb: 4096, port: 25565, maxPlayers: 10, name: 'x' }, { java: '/usr/bin/java', dir })
  assert.equal(l.cmd, '/usr/bin/java'); assert.equal(l.cwd, dir)
  assert.deepEqual(l.args, ['-Xms1024M', '-Xmx4096M', '-jar', 'server.jar', 'nogui'])
  assert.deepEqual(mc.launch({ ramMb: 1, port: 25565 }, { java: 'j', dir }).args.slice(0, 2), ['-Xms512M', '-Xmx512M'])
  assert.equal(mc.launch({ ramMb: 1e9, port: 25565 }, { java: 'j', dir }).args[1], '-Xmx65536M')
})

test('minecraft.parseLine: lo que dice la consola de un servidor real', () => {
  const P = mc.parseLine
  assert.deepEqual(P('[12:00:03] [Server thread/INFO]: Done (3.215s)! For help, type "help"'), { e: 'ready' })
  assert.deepEqual(P('[12:00:03 INFO]: Done (3,215s)! For help, type "help"'), { e: 'ready' })
  assert.deepEqual(P('[12:05:00] [Server thread/INFO]: Steve joined the game'), { e: 'join', name: 'Steve' })
  assert.deepEqual(P('[12:06:00] [Server thread/INFO]: Alex_99 left the game'), { e: 'leave', name: 'Alex_99' })
  assert.deepEqual(P('[12:07:00] [Server thread/INFO]: Stopping the server'), { e: 'stopping' })
  assert.deepEqual(P('[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!'), { e: 'failed', why: 'port' })
  assert.deepEqual(P('[12:00:01] [ServerMain/WARN]: You need to agree to the EULA in order to run the server.'), { e: 'failed', why: 'eula' })
  assert.deepEqual(P('java.lang.UnsupportedClassVersionError: net/minecraft/server/Main'), { e: 'failed', why: 'java' })
  assert.deepEqual(P('Exception in thread "main" java.lang.OutOfMemoryError: Java heap space'), { e: 'failed', why: 'memory' })
  assert.equal(P('[12:00:01] [Server thread/INFO]: <Steve> Done (1s)! lo dijo en el chat'), null) // un mensaje de chat NO es el aviso de «listo»
  assert.equal(P('[12:00:01] [Server thread/INFO]: Preparing level "world"'), null)
  assert.equal(P(''), null)
})

test('minecraft.ping: Server List Ping contra un servidor hecho a mano', async () => {
  const varint = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x) } while (n); return Buffer.from(b) }
  const json = JSON.stringify({ version: { name: '1.21.4', protocol: 769 }, players: { max: 20, online: 3 }, description: { text: 'hola' } })
  let got = null
  const srv = net.createServer((c) => {
    let buf = Buffer.alloc(0)
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      got = buf
      if (buf.length >= 4) { // handshake + status request recibidos: se contesta partido en dos trozos (también hay que juntarlos)
        const body = Buffer.concat([varint(0), varint(Buffer.byteLength(json)), Buffer.from(json)])
        const all = Buffer.concat([varint(body.length), body])
        c.write(all.subarray(0, 5)); setTimeout(() => c.write(all.subarray(5)), 30)
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const r = await mc.ping(port)
  assert.deepEqual(r, { online: 3, max: 20, version: '1.21.4' })
  assert.equal(got[1], 0x00, 'el primer paquete es el «handshake»')
  srv.close()
  assert.equal(await mc.ping(port, { timeoutMs: 500 }), null, 'sin servidor, null')
})

test('minecraft.ping: un servidor que contesta basura no cuelga ni lanza', async () => {
  const srv = net.createServer((c) => { c.on('data', () => c.write(Buffer.from([5, 0, 3, 120, 120, 120]))); c.on('error', () => {}) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  assert.equal(await mc.ping(srv.address().port, { timeoutMs: 600 }), null)
  srv.close()
})

// ───────────── Gestor ─────────────
function host(extra = {}) {
  const dir = tmp()
  const h = new GameHost({ dir, providers: { minecraft: fake }, limits: { START_MS: 5000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200 }, ...extra })
  return { h, dir }
}
const events = (h) => { const log = []; h.on('change', () => log.push(h.list().map((s) => s.status).join(','))); return log }
const stopAll = (h) => h.shutdown().catch(() => {})

test('defaultRamMb y tighten', () => {
  assert.equal(defaultRamMb(16 * 1024 ** 3), 4096)
  assert.equal(defaultRamMb(8 * 1024 ** 3), 2048)
  assert.equal(defaultRamMb(2 * 1024 ** 3), 1024)
  assert.equal(tighten(LIMITS, { START_MS: 100, MAX_SERVERS: 99, STOP_MS: -5, X: 1 }).START_MS, 100)
  assert.equal(tighten(LIMITS, { MAX_SERVERS: 99 }).MAX_SERVERS, LIMITS.MAX_SERVERS, 'solo se puede acortar')
  assert.equal(tighten(LIMITS, { STOP_MS: -5 }).STOP_MS, LIMITS.STOP_MS)
})

test('friendly: los errores de descarga se dicen en llano', () => {
  assert.match(friendly(new DownloadError('net', 'x')), /No hay conexión/)
  assert.match(friendly(new DownloadError('hash', 'x')), /no coincide con lo oficial/)
  assert.equal(friendly(new Error('algo')), 'algo')
})

test('ciclo completo: crear → preparando → encendido (de verdad escuchando solo en 127.0.0.1) → jugadores → apagar guardando', async () => {
  const { h, dir } = host()
  const log = events(h)
  try {
    const v = await h.create({ game: 'minecraft', name: '  Nuestro   mundo ', eula: true, ramMb: 1024, maxPlayers: 4 })
    assert.equal(v.status, 'preparing'); assert.equal(v.name, 'Nuestro mundo'); assert.equal(v.maxPlayers, 4)
    const id = v.id
    await until(() => h.view(id).status === 'running', 8000, 'running')
    const run = h.view(id)
    assert.equal(run.version, '1.99'); assert.equal(run.error, null)
    assert.ok(log.some((s) => s === 'preparing') && log.some((s) => s === 'starting') && log.some((s) => s === 'running'))

    // El servidor de verdad escucha en 127.0.0.1 (y su server.properties lo fija)
    const props = fs.readFileSync(path.join(dir, 'servers', id, 'server.properties'), 'utf8')
    assert.match(props, /^server-ip=127\.0\.0\.1$/m)
    assert.match(props, new RegExp(`^server-port=${run.port}$`, 'm'))
    const c = net.connect({ host: '127.0.0.1', port: run.port })
    await new Promise((r) => c.once('connect', r))
    c.write('hello Steve\n')
    await until(() => h.view(id).players.includes('Steve'), 4000, 'jugador')
    assert.equal(h.view(id).online, 1)
    await until(() => h.view(id).max === 10, 4000, 'ping')
    c.destroy()
    await until(() => h.view(id).players.length === 0 && h.view(id).online === 0, 4000, 'jugador se va')

    assert.ok(h.managedPorts().has(run.port))
    const done = await h.stop(id)
    assert.equal(done.status, 'stopped'); assert.equal(done.error, null)
    assert.equal(h.managedPorts().has(run.port), false, 'apagado = ya no es «mío»')
    assert.equal(await until(async () => !(await require('../src/core/gamehost').portFree(run.port)) === false, 3000, 'puerto liberado'), true)
    assert.ok(h.logs(id).some((l) => /Stopping the server/.test(l)), 'se apagó con el comando stop, no a la fuerza')

    // vuelve a encender sin descargar nada otra vez
    await h.start(id)
    await until(() => h.view(id).status === 'running', 8000, 'running otra vez')
    await h.stop(id)
  } finally { await stopAll(h) }
})

test('crear: sin EULA, sin nombre, juego desconocido o versión rara se rechazan y no dejan nada', async () => {
  const { h, dir } = host()
  await assert.rejects(h.create({ game: 'minecraft', name: 'x', eula: false }), /condiciones de uso/)
  await assert.rejects(h.create({ game: 'minecraft', name: 'x' }), /condiciones de uso/)
  await assert.rejects(h.create({ game: 'minecraft', name: '   ', eula: true }), /nombre/)
  await assert.rejects(h.create({ game: 'doom', name: 'x', eula: true }), /no está disponible/)
  await assert.rejects(h.create({ game: 'minecraft', name: 'x', eula: true, version: '../../etc' }), /versión no es válida/)
  assert.equal(h.list().length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'servers')), false)
})

test('límites: máximo de servidores y de servidores encendidos a la vez', async () => {
  const { h } = host({ limits: { MAX_SERVERS: 2, MAX_RUNNING: 1, START_MS: 5000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200 } })
  try {
    const a = await h.create({ game: 'minecraft', name: 'a', eula: true })
    const b = await h.create({ game: 'minecraft', name: 'b', eula: true, start: false })
    assert.notEqual(a.port, b.port, 'cada servidor, su puerto')
    await assert.rejects(h.create({ game: 'minecraft', name: 'c', eula: true }), /Ya tienes 2 servidores/)
    await until(() => h.view(a.id).status === 'running', 8000, 'a encendido')
    await until(() => h.view(b.id).status === 'stopped', 8000, 'b preparado')
    await assert.rejects(h.start(b.id), /Ya tienes 1 servidores encendidos/)
    await h.stop(a.id)
    await h.start(b.id)
    await until(() => h.view(b.id).status === 'running', 8000, 'b encendido')
  } finally { await stopAll(h) }
})

test('puerto ocupado por otro programa: se elige otro libre y se avisa', async () => {
  const { h } = host()
  const blocker = net.createServer()
  await new Promise((r) => blocker.listen(BASE, '127.0.0.1', r)).catch(() => {})
  try {
    const v = await h.create({ game: 'minecraft', name: 'p', eula: true, port: BASE, start: false })
    if (blocker.listening) assert.notEqual(v.port, BASE, 'no se queda con un puerto ocupado')
    await until(() => h.view(v.id).status === 'stopped', 8000, 'preparado')
    // y si lo ocupan DESPUÉS de crearlo, al encender se mueve
    const taken = net.createServer()
    await new Promise((r) => taken.listen(h.view(v.id).port, '127.0.0.1', r))
    await h.start(v.id)
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    const now = h.view(v.id)
    assert.notEqual(now.port, v.port); assert.match(now.note, /estaba ocupado/)
    taken.close()
  } finally { blocker.close(); await stopAll(h) }
})

test('se cae solo: queda en «error» con un motivo claro; y se puede volver a encender', async () => {
  const crash = { ...fake, launch: (s, o) => ({ ...fake.launch(s, o), args: ['-e', 'console.log("[00:00:00] [Server thread/INFO]: Starting"); setTimeout(() => { console.log("**** FAILED TO BIND TO PORT!"); process.exit(1) }, 150)'] }) }
  const { h } = host({ providers: { minecraft: crash } })
  try {
    const v = await h.create({ game: 'minecraft', name: 'c', eula: true })
    await until(() => h.view(v.id).status === 'error', 8000, 'error')
    assert.match(h.view(v.id).error, /está ocupado por otro programa/)
    assert.equal(h.managedPorts().size, 1, 'un servidor en error sigue contando como mío (su puerto no es «ajeno»)')
  } finally { await stopAll(h) }
})

test('un programa que no existe → «error» entendible, sin lanzar', async () => {
  const bad = { ...fake, launch: (s, o) => ({ ...fake.launch(s, o), cmd: path.join(tmp(), 'no-existe') }) }
  const { h } = host({ providers: { minecraft: bad } })
  try {
    const v = await h.create({ game: 'minecraft', name: 'c', eula: true })
    await until(() => h.view(v.id).status === 'error', 8000, 'error')
    assert.match(h.view(v.id).error, /No se pudo arrancar/)
  } finally { await stopAll(h) }
})

test('no termina de arrancar: se corta a los START_MS', async () => {
  const slow = { ...fake, launch: (s, o) => ({ ...fake.launch(s, o), args: ['-e', 'setInterval(() => {}, 1000)'] }) }
  const { h } = host({ providers: { minecraft: slow }, limits: { START_MS: 600, STOP_MS: 500, KILL_MS: 300, POLL_MS: 100 } })
  try {
    const v = await h.create({ game: 'minecraft', name: 's', eula: true })
    await until(() => h.view(v.id).status === 'error', 8000, 'error por tiempo')
    assert.match(h.view(v.id).error, /terminado de arrancar a tiempo/)
  } finally { await stopAll(h) }
})

test('apagar: si el servidor no hace caso a «stop», se corta a la fuerza tras el plazo', async () => {
  const deaf = { ...fake, launch: (s, o) => ({ ...fake.launch(s, o), args: ['-e', 'console.log("[00:00:00] [Server thread/INFO]: Done (0.1s)! For help, type \\"help\\""); setInterval(() => {}, 1000)'] }) }
  const { h } = host({ providers: { minecraft: deaf }, limits: { START_MS: 5000, STOP_MS: 400, KILL_MS: 300, POLL_MS: 5000 } })
  try {
    const v = await h.create({ game: 'minecraft', name: 'd', eula: true })
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    const t0 = Date.now()
    const r = await h.stop(v.id)
    assert.equal(r.status, 'stopped')
    assert.ok(Date.now() - t0 >= 350, 'esperó el plazo antes de cortar')
    assert.ok(Date.now() - t0 < 4000)
  } finally { await stopAll(h) }
})

test('fallo al preparar (sin conexión, descarga manipulada): «error» con el motivo y reintento posible', async () => {
  let fail = new DownloadError('hash', 'x')
  const flaky = { ...fake, prepare: async (s, o) => { if (fail) throw fail; return fake.prepare(s, o) } }
  const { h } = host({ providers: { minecraft: flaky } })
  try {
    const v = await h.create({ game: 'minecraft', name: 'f', eula: true })
    await until(() => h.view(v.id).status === 'error', 8000, 'error')
    assert.match(h.view(v.id).error, /no coincide con lo oficial/)
    fail = null
    await h.start(v.id)
    await until(() => h.view(v.id).status === 'running', 8000, 'running tras reintentar')
    assert.equal(h.view(v.id).error, null)
  } finally { await stopAll(h) }
})

test('cancelar una preparación', async () => {
  const slowPrep = { ...fake, prepare: (s, { signal }) => new Promise((_res, rej) => { signal.addEventListener('abort', () => rej(new DownloadError('abort', 'Cancelado.'))) }) }
  const { h } = host({ providers: { minecraft: slowPrep } })
  const v = await h.create({ game: 'minecraft', name: 'c', eula: true })
  assert.equal(h.cancel(v.id), true)
  await until(() => h.view(v.id).status === 'error', 3000, 'cancelado')
  assert.equal(h.view(v.id).error, 'Cancelado.')
  await h.shutdown()
})

test('el registro sobrevive: al reabrir, los servidores siguen (apagados) y se pueden encender', async () => {
  const { h, dir } = host()
  try {
    const v = await h.create({ game: 'minecraft', name: 'Persistente', eula: true, ramMb: 1536, maxPlayers: 7, room: 'sala1', open: true })
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    h.mark(v.id, { consented: true })
    await h.stop(v.id)
    const again = new GameHost({ dir, providers: { minecraft: fake }, limits: { START_MS: 5000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200 } })
    const w = again.view(v.id)
    assert.equal(w.status, 'stopped'); assert.equal(w.name, 'Persistente'); assert.equal(w.ramMb, 1536); assert.equal(w.maxPlayers, 7)
    assert.equal(w.room, 'sala1'); assert.equal(w.open, true); assert.equal(w.consented, true)
    await again.start(v.id)
    await until(() => again.view(v.id).status === 'running', 8000, 'running tras reabrir')
    await again.shutdown()
  } finally { await stopAll(h) }
})

test('un registro dañado o con datos raros no rompe nada ni se traga rutas ajenas', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ v: 1, servers: [
    { id: '../../etc/passwd', game: 'minecraft', name: 'x' }, { id: 'aaaaaaaaaaaa', game: 'doom', name: 'x' }, null, 'x',
    { id: 'bbbbbbbbbbbb', game: 'minecraft', name: '\u0000‮evil', ramMb: 'mucha', maxPlayers: 99999, port: 80, open: 'sí' }
  ] }))
  const h = new GameHost({ dir, providers: { minecraft: fake } })
  assert.deepEqual(h.list().map((s) => s.id), ['bbbbbbbbbbbb'])
  const s = h.view('bbbbbbbbbbbb')
  assert.ok(!/[\u0000‮]/.test(s.name)); assert.equal(s.maxPlayers, 100); assert.ok(s.port >= 1024); assert.equal(s.open, false)
  fs.writeFileSync(path.join(dir, 'servers.json'), '{no es json')
  assert.deepEqual(new GameHost({ dir, providers: { minecraft: fake } }).list(), [])
})

test('quitar: apaga, borra la carpeta (con el mundo) y lo olvida; con keepFiles la conserva', async () => {
  const { h, dir } = host()
  try {
    const a = await h.create({ game: 'minecraft', name: 'a', eula: true })
    await until(() => h.view(a.id).status === 'running', 8000, 'running')
    const folder = path.join(dir, 'servers', a.id)
    assert.ok(fs.existsSync(folder))
    assert.equal(await h.remove(a.id), true)
    assert.equal(fs.existsSync(folder), false)
    assert.equal(h.view(a.id), null)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'servers.json'), 'utf8')).servers.length, 0)
    assert.equal(await h.remove(a.id), false)

    const b = await h.create({ game: 'minecraft', name: 'b', eula: true, start: false })
    await until(() => h.view(b.id).status === 'stopped', 8000, 'preparado')
    await h.remove(b.id, { keepFiles: true })
    assert.ok(fs.existsSync(path.join(dir, 'servers', b.id)))
  } finally { await stopAll(h) }
})

test('shutdown: apaga todos los servidores encendidos (guardando) y no deja procesos', async () => {
  const { h } = host()
  const a = await h.create({ game: 'minecraft', name: 'a', eula: true })
  const b = await h.create({ game: 'minecraft', name: 'b', eula: true })
  await until(() => h.view(a.id).status === 'running' && h.view(b.id).status === 'running', 10000, 'ambos')
  const ports = [h.view(a.id).port, h.view(b.id).port]
  await h.shutdown()
  assert.deepEqual(h.list().map((s) => s.status), ['stopped', 'stopped'])
  for (const p of ports) assert.equal(await until(async () => require('../src/core/gamehost').portFree(p), 3000, 'liberado ' + p), true)
})

test('mark: solo cambia lo permitido', async () => {
  const { h } = host()
  const v = await h.create({ game: 'minecraft', name: 'm', eula: true, start: false })
  assert.equal(h.mark(v.id, { open: true, consented: true, port: 1, eula: false, name: 'hack', prepared: false }), true)
  const r = h.get(v.id)
  assert.equal(r.open, true); assert.equal(r.consented, true)
  assert.notEqual(r.port, 1); assert.equal(r.eula, true); assert.equal(r.name, 'm')
  assert.equal(h.mark('nope', { open: true }), false)
  await until(() => h.view(v.id).status === 'stopped', 8000, 'preparado')
  await h.shutdown()
})
