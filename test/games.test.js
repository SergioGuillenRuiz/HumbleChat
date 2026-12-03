'use strict'
// Servidores de juego propios: la plantilla de Minecraft (src/core/games/minecraft.js) y el gestor (src/core/gamehost.js).
// El gestor se prueba con procesos REALES y puertos reales, sin Java ni el juego: un programa de Node hace de servidor (genérico, que se da por
// encendido cuando abre el puerto) y otro habla como la consola de Minecraft (src/core/games/fake.js). No hay red ni descargas.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const dgram = require('node:dgram')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const mc = require('../src/core/games/minecraft')
const fake = require('../src/core/games/fake')
const { GameHost, tighten, LIMITS, defaultRamMb, portFree, probePort, NO_JAVA } = require('../src/core/gamehost')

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
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

// ───────────── La plantilla de Minecraft ─────────────
test('minecraft.writeProperties: fija server-ip=127.0.0.1, el puerto y sin consola remota, aunque el archivo diga otra cosa; conserva lo demás', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'server.properties'), '#Minecraft server properties\nserver-ip=0.0.0.0\nserver-port=1\nenable-rcon=true\nrcon.password=hola\ndifficulty=hard\nmax-players=3\nlevel-name=mi mundo\nmotd=Mi propio mensaje\n')
  mc.writeProperties(dir, { port: 25570, maxPlayers: 0, motd: 'Hola\nmundo' })
  const read = () => Object.fromEntries(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/=(.*)/s).slice(0, 2)))
  const p = read()
  assert.equal(p['server-ip'], '127.0.0.1'); assert.equal(p['server-port'], '25570'); assert.equal(p['enable-rcon'], 'false'); assert.equal(p['enable-query'], 'false')
  assert.equal(p.difficulty, 'hard'); assert.equal(p['level-name'], 'mi mundo'); assert.equal(p['max-players'], '3'); assert.equal(p.motd, 'Mi propio mensaje', 'no pisa el mensaje de la persona')
  assert.ok(!('online-mode' in p), 'sin pedirlo, no toca online-mode')
  mc.writeProperties(dir, { port: 25571, maxPlayers: 12, offline: true })
  assert.equal(read()['max-players'], '12'); assert.equal(read()['online-mode'], 'false')
  mc.writeProperties(dir, { port: 25571, offline: false })
  assert.equal(read()['online-mode'], 'true')
  const d2 = tmp(); mc.writeProperties(d2, { port: 25565, motd: 'Hola\nmundo' })
  const motd = fs.readFileSync(path.join(d2, 'server.properties'), 'utf8').split('\n').find((l) => l.startsWith('motd='))
  assert.equal(motd, 'motd=Hola mundo', 'un salto de línea en el nombre no se cuela como otra propiedad')
})

test('minecraft.before: el EULA solo se escribe si la persona lo aceptó; sin él (y sin uno ya aceptado en la carpeta) no se arranca', () => {
  const d = tmp()
  assert.throws(() => mc.before({ port: 25565, name: 'x' }, { dir: d }), /EULA/)
  assert.equal(fs.existsSync(path.join(d, 'eula.txt')), false)
  assert.equal(fs.existsSync(path.join(d, 'server.properties')), false, 'ni se toca la configuración')
  mc.before({ eula: true, port: 25566, name: 'x', offline: true }, { dir: d })
  assert.match(fs.readFileSync(path.join(d, 'eula.txt'), 'utf8'), /^eula=true$/m)
  assert.match(fs.readFileSync(path.join(d, 'server.properties'), 'utf8'), /^online-mode=false$/m)
  const d2 = tmp(); fs.writeFileSync(path.join(d2, 'eula.txt'), 'eula=true\n')
  mc.before({ port: 25567, name: 'y' }, { dir: d2 }) // ya lo había aceptado a mano
  assert.equal(mc.eulaAccepted(d2), true); assert.equal(mc.eulaAccepted(tmp()), false)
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
  assert.deepEqual(P('Error: LinkageError ... class file version 69.0, this version of the Java Runtime only recognizes class file versions up to 65.0'), { e: 'failed', why: 'java', java: 25 })
  assert.deepEqual(P('Exception in thread "main" java.lang.OutOfMemoryError: Java heap space'), { e: 'failed', why: 'memory' })
  assert.equal(P('[12:00:01] [Server thread/INFO]: <Steve> Done (1s)! lo dijo en el chat'), null)
  assert.equal(P('[12:00:01] [Server thread/INFO]: Preparing level "world"'), null)
  assert.equal(P(''), null)
})

test('minecraft.ping: Server List Ping contra un servidor hecho a mano (la respuesta llega partida en dos trozos)', async () => {
  const varint = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x) } while (n); return Buffer.from(b) }
  const json = JSON.stringify({ version: { name: '1.21.4', protocol: 769 }, players: { max: 20, online: 3 }, description: { text: 'hola' } })
  let got = null
  const srv = net.createServer((c) => {
    let buf = Buffer.alloc(0)
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]); got = buf
      if (buf.length >= 4) {
        const body = Buffer.concat([varint(0), varint(Buffer.byteLength(json)), Buffer.from(json)])
        const all = Buffer.concat([varint(body.length), body])
        c.write(all.subarray(0, 5)); setTimeout(() => c.write(all.subarray(5)), 30)
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  assert.deepEqual(await mc.ping(port), { online: 3, max: 20, version: '1.21.4' })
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
const LIM = { START_MS: 6000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200 }
function host(extra = {}) {
  const dir = tmp()
  const h = new GameHost({ dir, hooks: { minecraft: fake }, limits: LIM, ...extra })
  return { h, dir }
}
const stopAll = (h) => h.shutdown().catch(() => {})

/** Un servidor GENÉRICO: un programa de Node que abre el puerto (como cualquier juego) y atiende a quien se conecte. */
function genericServer({ boot = 300, extra = '' } = {}) {
  const srvDir = tmp()
  const script = path.join(srvDir, 'srv.js')
  fs.writeFileSync(script, `
    const net = require('net'); const port = +process.argv[2]; const boot = +process.argv[3] || 0
    const who = new Set()
    console.log('arrancando')
    const s = net.createServer((c) => { who.add(c); c.on('close', () => who.delete(c)); c.on('error', () => {}); c.on('data', (d) => c.write(d)) })
    ${extra}
    setTimeout(() => s.listen(port, '127.0.0.1', () => console.log('escuchando')), boot)
  `)
  return { srvDir, script, o: (port, over = {}) => ({ name: 'Mi juego', dir: srvDir, file: process.execPath, kind: 'exe', args: [script, String(port), String(boot)], port, start: true, ...over }) }
}

test('defaultRamMb y tighten', () => {
  assert.equal(defaultRamMb(16 * 1024 ** 3), 4096); assert.equal(defaultRamMb(8 * 1024 ** 3), 2048); assert.equal(defaultRamMb(2 * 1024 ** 3), 1024)
  assert.equal(tighten(LIMITS, { START_MS: 100, MAX_SERVERS: 99, STOP_MS: -5, X: 1 }).START_MS, 100)
  assert.equal(tighten(LIMITS, { MAX_SERVERS: 99 }).MAX_SERVERS, LIMITS.MAX_SERVERS, 'solo se puede acortar')
  assert.equal(tighten(LIMITS, { STOP_MS: -5 }).STOP_MS, LIMITS.STOP_MS)
})

test('portFree y probePort ven TCP y UDP de verdad', async () => {
  const p = await freePort()
  assert.equal(await portFree(p), true); assert.equal(await probePort(p, ['tcp']), false)
  const s = net.createServer(); await new Promise((r) => s.listen(p, '127.0.0.1', r))
  assert.equal(await portFree(p), false); assert.equal(await probePort(p, ['tcp']), true)
  await new Promise((r) => s.close(r))
  const u = dgram.createSocket('udp4'); await new Promise((r) => u.bind(p, '127.0.0.1', r))
  assert.equal(await portFree(p, ['udp']), false); assert.equal(await portFree(p, ['tcp']), true)
  assert.equal(await probePort(p, ['udp']), true)
  await new Promise((r) => u.close(r))
  assert.equal(await probePort(p, ['udp']), false)
})

test('servidor GENÉRICO, ciclo completo: crear → arrancando → encendido (porque abre el puerto) → apagar → volver a encender', async () => {
  const { h } = host()
  const g = genericServer({ boot: 500 })
  const port = await freePort()
  const seen = []
  h.on('change', () => seen.push(h.list()[0]?.status))
  try {
    const v = await h.create(g.o(port))
    assert.equal(v.status, 'starting'); assert.equal(v.kind, 'exe'); assert.equal(v.gameName, 'Servidor propio'); assert.equal(v.game, null); assert.deepEqual(v.protos, ['tcp'])
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido')
    assert.ok(seen.includes('starting') && seen.includes('running'))
    assert.ok(h.managedPorts().has(port)); assert.equal(h.logs(v.id)[0], 'arrancando')
    // el juego de verdad responde por el puerto
    const c = net.connect({ host: '127.0.0.1', port }); await new Promise((r) => c.once('connect', r))
    c.write('hola'); assert.equal(await new Promise((r) => c.once('data', (d) => r(String(d)))), 'hola'); c.destroy()
    const done = await h.stop(v.id)
    assert.equal(done.status, 'stopped'); assert.equal(done.error, null)
    assert.equal(h.managedPorts().has(port), false)
    assert.equal(await until(() => portFree(port), 3000, 'puerto liberado'), true)
    await h.start(v.id)
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido otra vez')
  } finally { await stopAll(h) }
})

test('plantilla de Minecraft: se enciende por la consola («Done»), cuenta jugadores, se apaga con «stop» y escribe server.properties', async () => {
  const { h } = host()
  const mcDir = tmp(); fs.writeFileSync(path.join(mcDir, 'server.jar'), 'x')
  const port = await freePort()
  try {
    const v = await h.create({ name: '  Nuestro   mundo ', dir: mcDir, file: path.join(mcDir, 'server.jar'), kind: 'jar', game: 'minecraft', port, maxPlayers: 4, eula: true, offline: true })
    assert.equal(v.name, 'Nuestro mundo'); assert.equal(v.gameName, 'Minecraft'); assert.equal(v.status, 'starting')
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    const props = fs.readFileSync(path.join(mcDir, 'server.properties'), 'utf8')
    assert.match(props, /^server-ip=127\.0\.0\.1$/m); assert.match(props, new RegExp(`^server-port=${port}$`, 'm')); assert.match(props, /^online-mode=false$/m)
    assert.match(fs.readFileSync(path.join(mcDir, 'eula.txt'), 'utf8'), /^eula=true$/m)
    const c = net.connect({ host: '127.0.0.1', port }); await new Promise((r) => c.once('connect', r)); c.write('hello Steve\n')
    await until(() => h.view(v.id).players.includes('Steve') && h.view(v.id).online === 1, 4000, 'jugador')
    await until(() => h.view(v.id).max === 10, 4000, 'ping')
    c.destroy()
    await until(() => h.view(v.id).players.length === 0 && h.view(v.id).online === 0, 4000, 'se va')
    assert.equal((await h.stop(v.id)).status, 'stopped')
    assert.ok(h.logs(v.id).some((l) => /Stopping the server/.test(l)), 'se apagó con el comando stop (guarda el mundo), no a la fuerza')
    assert.ok(fs.existsSync(path.join(mcDir, 'server.jar')), 'sus archivos siguen donde estaban')
  } finally { await stopAll(h) }
})

test('Minecraft sin EULA aceptado (ni ahora ni ya en la carpeta): no se crea; con eula.txt ya aceptado a mano, sí', async () => {
  const { h } = host()
  const d = tmp(); fs.writeFileSync(path.join(d, 'server.jar'), 'x')
  const o = { name: 'mc', dir: d, file: path.join(d, 'server.jar'), kind: 'jar', game: 'minecraft', port: await freePort(), start: false }
  await assert.rejects(h.create(o), /condiciones de uso/)
  assert.equal(h.list().length, 0)
  fs.writeFileSync(path.join(d, 'eula.txt'), 'eula=true\n')
  assert.equal((await h.create(o)).status, 'stopped')
})

test('crear: lo que no cuadra se rechaza y no deja nada', async () => {
  const { h } = host()
  const g = genericServer(); const p = await freePort()
  const ok = g.o(p, { start: false })
  await assert.rejects(h.create({ ...ok, name: '   ' }), /nombre/)
  await assert.rejects(h.create({ ...ok, dir: path.join(g.srvDir, 'no-existe') }), /carpeta del servidor ya no está/)
  await assert.rejects(h.create({ ...ok, dir: g.script }), /carpeta del servidor ya no está/)
  await assert.rejects(h.create({ ...ok, file: path.join(g.srvDir, 'nada') }), /No encuentro el archivo/)
  await assert.rejects(h.create({ ...ok, file: g.srvDir }), /No encuentro el archivo/)
  await assert.rejects(h.create({ ...ok, kind: 'js' }), /tipo de archivo/)
  await assert.rejects(h.create({ ...ok, game: 'doom' }), /no está en la lista/)
  await assert.rejects(h.create({ ...ok, port: undefined }), /puerto/)
  await assert.rejects(h.create({ ...ok, port: 80 }), /puerto/)
  await assert.rejects(h.create({ ...ok, port: 70000 }), /puerto/)
  await assert.rejects(h.create({ ...ok, args: 'a "sin cerrar' }), /comillas/)
  assert.equal(h.list().length, 0)
  await h.create(ok)
  await assert.rejects(h.create({ ...ok, name: 'otro' }), /ya usa el puerto/)
  assert.equal(h.list().length, 1)
})

test('por el catálogo: sin puerto, un juego conocido usa el suyo (y sus protocolos)', async () => {
  const { h } = host()
  const g = genericServer()
  const v = await h.create({ ...g.o(0, { start: false, port: undefined, game: 'factorio' }) })
  assert.equal(v.port, 34197); assert.deepEqual(v.protos, ['udp']); assert.equal(v.gameName, 'Factorio')
})

test('límites: máximo de servidores y de servidores encendidos a la vez', async () => {
  const { h } = host({ limits: { ...LIM, MAX_SERVERS: 2, MAX_RUNNING: 1 } })
  try {
    const g = genericServer()
    const a = await h.create(g.o(await freePort(), { name: 'a' }))
    const b = await h.create(g.o(await freePort(), { name: 'b', start: false }))
    await assert.rejects(h.create(g.o(await freePort(), { name: 'c' })), /Ya tienes 2 servidores/)
    await until(() => h.view(a.id).status === 'running', 8000, 'a encendido')
    await assert.rejects(h.start(b.id), /Ya tienes 1 servidores encendidos/)
    await h.stop(a.id); await h.start(b.id)
    await until(() => h.view(b.id).status === 'running', 8000, 'b encendido')
  } finally { await stopAll(h) }
})

test('puerto ocupado por otro programa: en un servidor genérico es un error claro; en Minecraft Pchat elige otro y avisa', async () => {
  const { h } = host()
  const g = genericServer()
  const p = await freePort(); const blocker = net.createServer(); await new Promise((r) => blocker.listen(p, '127.0.0.1', r))
  let taken = null
  try {
    const v = await h.create(g.o(p, { name: 'genérico' }))
    await until(() => h.view(v.id).status === 'error', 6000, 'error')
    assert.match(h.view(v.id).error, new RegExp(`puerto ${p} ya lo usa otro programa`))
    const d = tmp(); fs.writeFileSync(path.join(d, 'server.jar'), 'x')
    const mp = await freePort()
    const m = await h.create({ name: 'mc', dir: d, file: path.join(d, 'server.jar'), kind: 'jar', game: 'minecraft', port: mp, eula: true, start: false })
    taken = net.createServer(); await new Promise((r) => taken.listen(mp, '127.0.0.1', r))
    await h.start(m.id)
    await until(() => h.view(m.id).status === 'running', 8000, 'running')
    assert.notEqual(h.view(m.id).port, mp); assert.match(h.view(m.id).note, /estaba ocupado/)
  } finally { blocker.close(); taken?.close(); await stopAll(h) }
})

test('un servidor .jar sin Java en el equipo: el error dice qué hacer, y con Java se lanza con ESE Java', async () => {
  const calls = []
  const { EventEmitter } = require('node:events')
  const spawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = { write() {}, on() {} }; c.pid = 0; c.kill = () => { c.emit('exit', 0, null) }; return c }
  let java = null
  const { h } = host({ findJava: async () => java, spawn })
  const d = tmp(); fs.writeFileSync(path.join(d, 'x.jar'), 'x')
  try {
    const v = await h.create({ name: 'j', dir: d, file: path.join(d, 'x.jar'), kind: 'jar', port: await freePort(), ramMb: 2048 })
    await until(() => h.view(v.id).status === 'error', 4000, 'error')
    assert.equal(h.view(v.id).error, NO_JAVA); assert.match(NO_JAVA, /Instálalo/); assert.equal(calls.length, 0, 'sin Java no se lanza nada')
    java = { file: '/opt/java/bin/java', major: 21 }
    await h.start(v.id)
    await until(() => calls.length === 1, 4000, 'lanzado')
    assert.equal(calls[0].cmd, '/opt/java/bin/java'); assert.deepEqual(calls[0].args, ['-Xms1024M', '-Xmx2048M', '-jar', path.join(d, 'x.jar')]); assert.equal(calls[0].opts.cwd, d)
  } finally { await stopAll(h) }
})

test('se cae solo: queda en «error» con un motivo claro; y se puede volver a encender', async () => {
  const { h } = host()
  const d = tmp(); const s = path.join(d, 'c.js'); fs.writeFileSync(s, 'console.log("hola"); setTimeout(() => process.exit(3), 150)')
  try {
    const v = await h.create({ name: 'c', dir: d, file: process.execPath, kind: 'exe', args: [s], port: await freePort() })
    await until(() => h.view(v.id).status === 'error', 8000, 'error')
    assert.match(h.view(v.id).error, /se cerró solo \(código 3\)/); assert.deepEqual(h.logs(v.id), ['hola'])
    assert.equal(h.managedPorts().size, 0)
    await h.start(v.id)
    await until(() => h.view(v.id).status === 'error', 8000, 'otra vez')
  } finally { await stopAll(h) }
})

test('un archivo sin permiso de ejecución → error entendible, sin lanzar', { skip: process.platform === 'win32' }, async () => {
  const { h } = host()
  const d = tmp(); const f = path.join(d, 'juego'); fs.writeFileSync(f, 'no soy un programa', { mode: 0o644 })
  try {
    const v = await h.create({ name: 'c', dir: d, file: f, kind: 'exe', port: await freePort() })
    await until(() => h.view(v.id).status === 'error', 8000, 'error')
    assert.match(h.view(v.id).error, /No se pudo arrancar el servidor: el archivo no tiene permiso para ejecutarse/)
  } finally { await stopAll(h) }
})

test('encendido pero sin abrir nunca el puerto: se corta a los START_MS con un mensaje que apunta al puerto', async () => {
  const { h } = host({ limits: { ...LIM, START_MS: 700, STOP_MS: 500, KILL_MS: 300 } })
  const d = tmp(); const s = path.join(d, 'mudo.js'); fs.writeFileSync(s, 'setInterval(() => {}, 1000)')
  try {
    const p = await freePort()
    const v = await h.create({ name: 's', dir: d, file: process.execPath, kind: 'exe', args: [s], port: p })
    await until(() => h.view(v.id).status === 'error', 8000, 'error por tiempo')
    assert.match(h.view(v.id).error, new RegExp(`no ha abierto el puerto ${p} a tiempo`))
  } finally { await stopAll(h) }
})

test('apagar: si no hace caso ni a la señal de terminar, se corta a la fuerza tras los plazos', { skip: process.platform === 'win32' }, async () => {
  const { h } = host({ limits: { ...LIM, STOP_MS: 400, KILL_MS: 300 } })
  const g = genericServer({ boot: 100, extra: "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" })
  try {
    const p = await freePort()
    const v = await h.create(g.o(p))
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    const t0 = Date.now()
    assert.equal((await h.stop(v.id)).status, 'stopped')
    assert.ok(Date.now() - t0 >= 650, 'esperó los dos plazos antes de cortar'); assert.ok(Date.now() - t0 < 5000)
    assert.equal(await until(() => portFree(p), 3000, 'liberado'), true)
  } finally { await stopAll(h) }
})

test('un start.sh que lanza el servidor como hijo: al apagar no queda nada vivo (se manda la señal a todo el grupo)', { skip: process.platform === 'win32' }, async () => {
  const { h } = host()
  const g = genericServer({ boot: 100 })
  const p = await freePort()
  const sh = path.join(g.srvDir, 'start.sh')
  fs.writeFileSync(sh, `#!/bin/sh\n"${process.execPath}" "${g.script}" ${p} 100\necho terminado\n`, { mode: 0o755 })
  try {
    const v = await h.create({ name: 'sh', dir: g.srvDir, file: sh, kind: 'script', port: p })
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    assert.equal(await portFree(p), false)
    await h.stop(v.id)
    assert.equal(await until(() => portFree(p), 4000, 'el hijo también murió'), true)
  } finally { await stopAll(h) }
})

test('un servidor solo-UDP se da por encendido cuando el sistema lo ve escuchando', async () => {
  const { h } = host({ limits: { ...LIM, START_MS: 20000 } })
  const d = tmp(); const s = path.join(d, 'udp.js')
  fs.writeFileSync(s, "const d = require('dgram').createSocket('udp4'); d.bind(+process.argv[2], '127.0.0.1', () => console.log('listo')); setInterval(() => {}, 1000)")
  try {
    const p = await freePort()
    const v = await h.create({ name: 'u', dir: d, file: process.execPath, kind: 'exe', args: [s, String(p)], port: p, protos: ['udp'] })
    assert.deepEqual(v.protos, ['udp'])
    await until(() => h.view(v.id).status === 'running', 15000, 'encendido por UDP')
    assert.equal((await h.stop(v.id)).status, 'stopped')
  } finally { await stopAll(h) }
})

test('el registro sobrevive: al reabrir, los servidores siguen (apagados) con sus ajustes y se pueden encender', async () => {
  const { h, dir } = host()
  const g = genericServer()
  try {
    const v = await h.create(g.o(await freePort(), { name: 'Persistente', ramMb: 1536, maxPlayers: 7, room: 'sala1', open: true }))
    await until(() => h.view(v.id).status === 'running', 8000, 'running')
    h.mark(v.id, { consented: true })
    await h.stop(v.id)
    const again = new GameHost({ dir, hooks: { minecraft: fake }, limits: LIM })
    const w = again.view(v.id)
    assert.equal(w.status, 'stopped'); assert.equal(w.name, 'Persistente'); assert.equal(w.ramMb, 1536); assert.equal(w.maxPlayers, 7)
    assert.equal(w.room, 'sala1'); assert.equal(w.open, true); assert.equal(w.consented, true); assert.equal(w.dir, g.srvDir)
    await again.start(v.id)
    await until(() => again.view(v.id).status === 'running', 8000, 'running tras reabrir')
    await again.shutdown()
  } finally { await stopAll(h) }
})

test('los argumentos que escribió la persona van DESPUÉS de los de arranque y se guardan', async () => {
  const { h } = host()
  const g = genericServer()
  const v = await h.create(g.o(await freePort(), { start: false, args: '-mundo "Mi mundo" -x' }))
  assert.deepEqual(h.get(v.id).args, ['-mundo', 'Mi mundo', '-x'])
})

test('un registro dañado o con datos raros no rompe nada: rutas relativas, tipos o ids falsos se descartan', () => {
  const dir = tmp()
  const good = { id: 'bbbbbbbbbbbb', name: '\u0000‮evil', game: 'doom', dir: os.tmpdir(), file: process.execPath, kind: 'exe', ramMb: 'mucha', maxPlayers: 99999, port: 80, open: 'sí', args: ['a', 5, null] }
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ v: 2, servers: [
    { ...good, id: '../../etc/passwd' }, { ...good, id: 'aaaaaaaaaaaa', dir: 'relativa' }, { ...good, id: 'cccccccccccc', file: '../x' }, { ...good, id: 'dddddddddddd', kind: 'rm -rf' }, null, 'x', good
  ] }))
  const h = new GameHost({ dir, hooks: {} })
  assert.deepEqual(h.list().map((s) => s.id), ['bbbbbbbbbbbb'])
  const s = h.view('bbbbbbbbbbbb')
  assert.ok(!/[\u0000‮]/.test(s.name)); assert.equal(s.game, null); assert.equal(s.maxPlayers, 100); assert.ok(s.port >= 1024); assert.equal(s.open, false); assert.deepEqual(s.args, ['a', '5', 'null'])
  fs.writeFileSync(path.join(dir, 'servers.json'), '{no es json')
  assert.deepEqual(new GameHost({ dir, hooks: {} }).list(), [])
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ v: 1, servers: [good] })) // el formato anterior no se lee
  assert.deepEqual(new GameHost({ dir, hooks: {} }).list(), [])
})

test('quitar: apaga y olvida el servidor, pero NUNCA borra sus archivos ni su mundo', async () => {
  const { h, dir } = host()
  const g = genericServer()
  try {
    fs.mkdirSync(path.join(g.srvDir, 'world')); fs.writeFileSync(path.join(g.srvDir, 'world', 'nivel.dat'), 'mi mundo')
    const a = await h.create(g.o(await freePort()))
    await until(() => h.view(a.id).status === 'running', 8000, 'running')
    assert.equal(await h.remove(a.id), true)
    assert.equal(h.view(a.id), null)
    assert.equal(fs.readFileSync(path.join(g.srvDir, 'world', 'nivel.dat'), 'utf8'), 'mi mundo'); assert.ok(fs.existsSync(g.script))
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'servers.json'), 'utf8')).servers.length, 0)
    assert.equal(await h.remove(a.id), false)
  } finally { await stopAll(h) }
})

test('shutdown: apaga todos los servidores encendidos y no deja procesos', async () => {
  const { h } = host()
  const g = genericServer({ boot: 100 })
  const ps = [await freePort(), await freePort()]
  const a = await h.create(g.o(ps[0], { name: 'a' })); const b = await h.create(g.o(ps[1], { name: 'b' }))
  await until(() => h.view(a.id).status === 'running' && h.view(b.id).status === 'running', 10000, 'ambos')
  await h.shutdown()
  assert.deepEqual(h.list().map((s) => s.status), ['stopped', 'stopped'])
  for (const p of ps) assert.equal(await until(() => portFree(p), 3000, 'liberado ' + p), true)
})

test('mark: solo cambia lo permitido', async () => {
  const { h } = host()
  const g = genericServer()
  const v = await h.create(g.o(await freePort(), { start: false, name: 'm' }))
  const port = h.get(v.id).port
  assert.equal(h.mark(v.id, { open: true, consented: true, port: 1, kind: 'jar', file: '/bin/sh', dir: '/', args: ['x'], name: 'hack' }), true)
  const r = h.get(v.id)
  assert.equal(r.open, true); assert.equal(r.consented, true)
  assert.equal(r.port, port); assert.equal(r.kind, 'exe'); assert.equal(r.file, process.execPath); assert.equal(r.dir, g.srvDir); assert.equal(r.name, 'm')
  assert.equal(h.mark('nope', { open: true }), false)
})
