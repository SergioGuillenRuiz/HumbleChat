'use strict'
// Administración de un servidor de juego (src/core/gamehost.js): consola, jugadores, opciones, políticas (apagar si está vacío, reiniciar si
// se cae) y acceso. Con procesos y puertos REALES: el servidor falso de src/core/games/fake.js habla como la consola de Minecraft.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const fake = require('../src/core/games/fake')
const { GameHost, cleanPolicy, cleanAccess, POLICY_DEFAULT } = require('../src/core/gamehost')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-adm-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what); await sleep(25) } }
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const LIM = { START_MS: 6000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 150, POLICY_MS: 100, MIN_MS: 400, RESTART_MS: 100 }
const stopAll = (h) => h.shutdown().catch(() => {})
const HEX = (c) => c.repeat(64)

async function mk(extra = {}, over = {}) {
  const data = tmp(); const dir = tmp(); fs.writeFileSync(path.join(dir, 'server.jar'), 'x')
  const h = new GameHost({ dir: data, hooks: { minecraft: fake }, limits: LIM, ...extra })
  const port = await freePort()
  const v = await h.create({ name: 'Mundo', dir, file: path.join(dir, 'server.jar'), kind: 'jar', game: 'minecraft', port, eula: true, offline: true, start: false, ...over })
  return { h, data, dir, port, id: v.id }
}
const join = async (port, name) => { const c = net.connect({ host: '127.0.0.1', port }); await new Promise((r) => c.once('connect', r)); c.write(`hello ${name}\n`); c.on('error', () => {}); return c }

test('políticas y acceso: valores por defecto apagados, se limpian, se guardan y se recuperan al reabrir', async () => {
  assert.deepEqual(POLICY_DEFAULT, { autoStopMin: 0, autoRestart: false, backupEveryH: 0, backupKeep: 5, backupOnStop: false, schedule: { on: false, days: 0, at: 1200, forMin: 0 } }) // todo apagado, también el encendido programado
  assert.deepEqual(cleanPolicy({ autoStopMin: 99999, backupEveryH: -3, backupKeep: 0, autoRestart: 'sí', backupOnStop: true, x: 1 }), { autoStopMin: 720, autoRestart: false, backupEveryH: 0, backupKeep: 1, backupOnStop: true, schedule: { on: false, days: 0, at: 1200, forMin: 0 } })
  assert.deepEqual(cleanPolicy({ autoStopMin: 'diez' }, { ...POLICY_DEFAULT, autoStopMin: 15 }).autoStopMin, 15, 'lo que no es un número se queda como estaba')
  assert.deepEqual(cleanAccess({ mode: 'list', allow: [HEX('a'), HEX('a'), 'corto', 5, HEX('B'), HEX('b')] }), { mode: 'list', allow: [HEX('a'), HEX('b')] }, 'sin repetidos ni ids mal formados')
  assert.deepEqual(cleanAccess({ mode: 'raro' }), { mode: 'all', allow: [] })
  assert.equal(cleanAccess({ allow: Array.from({ length: 80 }, (_, i) => i.toString(16).padStart(64, '0')) }).allow.length, 32, 'tope de personas')
  const { h, data, id } = await mk()
  assert.deepEqual(h.view(id).policy, POLICY_DEFAULT); assert.deepEqual(h.view(id).access, { mode: 'all', allow: [] })
  let fired = 0; h.on('access', () => fired++)
  h.setPolicy(id, { autoStopMin: 10, autoRestart: true, backupEveryH: 6, backupKeep: 3 }); h.setAccess(id, { mode: 'list', allow: [HEX('c')] })
  assert.equal(fired, 1)
  h.edit(id, { name: '  Otro   nombre ', maxPlayers: 500, ramMb: 100 })
  const h2 = new GameHost({ dir: data, hooks: { minecraft: fake }, limits: LIM })
  const v = h2.view(id)
  assert.deepEqual(v.policy, { autoStopMin: 10, autoRestart: true, backupEveryH: 6, backupKeep: 3, backupOnStop: false, schedule: { on: false, days: 0, at: 1200, forMin: 0 } }); assert.deepEqual(v.access, { mode: 'list', allow: [HEX('c')] })
  assert.equal(v.name, 'Otro nombre'); assert.equal(v.maxPlayers, 100); assert.equal(v.ramMb, 512, 'los valores se acotan')
  assert.throws(() => h.edit(id, { name: '   ' }), /nombre/); assert.throws(() => h.setPolicy('000000000000', {}), /no existe/); assert.throws(() => h.setAccess('000000000000', {}), /no existe/)
  await stopAll(h); await stopAll(h2)
})

test('consola: escribir órdenes solo con el servidor encendido, una línea, sin barra inicial en Minecraft; el eco y la respuesta salen en el registro', async () => {
  const { h, id, port } = await mk()
  try {
    assert.throws(() => h.command(id, 'list'), /apagado/)
    await h.start(id); await until(() => h.view(id).status === 'running')
    const c = await join(port, 'Steve'); await until(() => h.view(id).players.includes('Steve'))
    h.command(id, '/say hola a todos')
    await until(() => h.logs(id).some((l) => /\[Server\] hola a todos/.test(l)), 4000, 'respuesta')
    assert.ok(h.logs(id).includes('› say hola a todos'), 'el eco de lo escrito va marcado y sin la barra')
    h.command(id, 'list'); await until(() => h.logs(id).some((l) => /There are 1 of a max of 10 players online: Steve/.test(l)))
    for (const bad of ['', '   ', 'a\nb', 'a\rb', 'a\u0000b', 'x'.repeat(257), 'a b']) assert.throws(() => h.command(id, bad), /Escribe|no vale/, JSON.stringify(bad).slice(0, 20))
    assert.throws(() => h.command('000000000000', 'list'), /no existe/)
    c.destroy()
    h.command(id, 'stop'); await until(() => h.view(id).status === 'stopped', 6000, 'stop por la consola')
    assert.throws(() => h.command(id, 'list'), /apagado/)
  } finally { await stopAll(h) }
})

test('logsSince: lectura incremental por posición, tope del registro y se reinicia al volver a encender', async () => {
  const { h, id } = await mk({}, {})
  try {
    await h.start(id); await until(() => h.view(id).status === 'running')
    const a = h.logsSince(id, 0, null); assert.equal(a.reset, true); assert.ok(a.lines.length >= 2); assert.equal(a.lines[0].n, 1)
    assert.equal(a.next, a.lines.at(-1).n)
    h.command(id, 'say uno'); await until(() => h.logsSince(id, a.next, a.run).lines.some((x) => /uno/.test(x.l)))
    const b = h.logsSince(id, a.next, a.run); assert.equal(b.reset, false); assert.ok(b.lines.every((x) => x.n > a.next))
    assert.deepEqual(h.logsSince(id, b.next, b.run).lines, [], 'sin novedades, nada')
    for (let i = 0; i < 400; i++) h._push(id, h.rts.get(id), 'relleno ' + i) // más que LOG_LINES (300)
    const c = h.logsSince(id, 0, a.run); assert.equal(c.lines.length, 300); assert.ok(c.lines[0].n > 100, 'los números siguen subiendo aunque se descarten líneas viejas')
    await h.stop(id); await h.start(id)
    const d = h.logsSince(id, b.next, a.run); assert.equal(d.reset, true, 'otra tanda: el que mira empieza de cero'); assert.notEqual(d.run, a.run)
    assert.deepEqual(h.logsSince('000000000000', 5, 1), { run: 0, next: 0, lines: [], reset: true })
  } finally { await stopAll(h) }
})

test('waitLog: se cumple cuando la consola dice algo, caduca si no, y se libera si el servidor se apaga', async () => {
  const { h, id } = await mk()
  try {
    await h.start(id); await until(() => h.view(id).status === 'running')
    const p = h.waitLog(id, /Saved the game/, 3000); h.command(id, 'save-all flush'); assert.equal(await p, true)
    assert.equal(await h.waitLog(id, /nunca-saldrá/, 150), false)
    const q = h.waitLog(id, /nunca-saldrá/, 8000); await h.stop(id); assert.equal(await q, false, 'al apagarse no se queda esperando')
    assert.equal(await h.waitLog('000000000000', /x/, 50), false)
  } finally { await stopAll(h) }
})

test('jugadores y opciones: listas del propio servidor, acciones traducidas a órdenes válidas, y nada que no sea un nombre de jugador', async () => {
  const { h, id, dir, port } = await mk()
  try {
    assert.equal(h.view(id).caps.players, true); assert.equal(h.view(id).caps.options, true); assert.equal(h.view(id).caps.hot, true); assert.ok(h.view(id).caps.quick.length >= 3)
    fs.writeFileSync(path.join(dir, 'whitelist.json'), JSON.stringify([{ name: 'Ana', uuid: 'x' }, { name: 'mal nombre!', uuid: 'y' }, { nope: 1 }]))
    fs.writeFileSync(path.join(dir, 'ops.json'), JSON.stringify([{ name: 'Jefe', level: 4 }])); fs.writeFileSync(path.join(dir, 'banned-players.json'), JSON.stringify([{ name: 'Troll', reason: 'spam\n' }]))
    const p0 = h.playersInfo(id); assert.deepEqual(p0.whitelist, ['Ana']); assert.deepEqual(p0.ops, ['Jefe']); assert.deepEqual(p0.banned, [{ name: 'Troll', reason: 'spam ' }]); assert.equal(p0.live, false)
    fs.writeFileSync(path.join(dir, 'whitelist.json'), '{esto no es json'); assert.deepEqual(h.playersInfo(id).whitelist, [], 'un archivo roto no tira nada')
    assert.throws(() => h.playerAction(id, 'kick', 'Ana'), /apagado/)
    await h.start(id); await until(() => h.view(id).status === 'running')
    const c = await join(port, 'Troll2'); await until(() => h.view(id).players.includes('Troll2'))
    assert.deepEqual(h.playersInfo(id).online, ['Troll2'])
    h.playerAction(id, 'kick', 'Troll2'); await until(() => h.logs(id).some((l) => /Kicked Troll2/.test(l)), 4000, 'kick'); await until(() => h.view(id).players.length === 0)
    h.playerAction(id, 'wl-add', 'Ana'); assert.ok(h.logs(id).includes('› whitelist add Ana'))
    for (const [a, n] of [['kick', 'a b'], ['kick', 'a;stop'], ['kick', 'a\nstop'], ['kick', ''], ['kick', 'x'.repeat(40)], ['sudo', 'Ana'], ['ban', 5], ['__proto__', 'Ana']]) assert.throws(() => h.playerAction(id, a, n), /nombre|Acción/, `${a} ${n}`)
    // opciones
    const o = h.options(id); assert.equal(o.find((x) => x.k === 'pvp').value, true); assert.equal(o.find((x) => x.k === 'difficulty').t, 'enum')
    const after = h.setOptions(id, { pvp: false, difficulty: 'hard', 'view-distance': 8, motd: 'Hola mundo' })
    assert.equal(after.find((x) => x.k === 'pvp').value, false); assert.match(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8'), /^difficulty=hard$/m)
    for (const bad of [{ 'server-port': 1 }, { 'online-mode': false }, { 'enable-rcon': true }, { pvp: 'no' }, { difficulty: 'imposible' }, { 'view-distance': 99 }, { 'view-distance': 1.5 }, null, 5, { __proto__: { a: 1 }, constructor: 1 }])
      assert.throws(() => h.setOptions(id, bad), /opción|no válido|Valor|va de/i, JSON.stringify(bad))
    c.destroy()
  } finally { await stopAll(h) }
})

test('política «apagar si no hay nadie»: apaga tras el plazo con el servidor vacío, no con gente dentro, y no hace nada sin la política', async () => {
  const { h, id, port } = await mk()
  try {
    const stopped = []; h.on('autostop', (x) => stopped.push(x))
    h.setPolicy(id, { autoStopMin: 1 }) // 1 «minuto» = 400 ms en las pruebas
    await h.start(id); await until(() => h.view(id).status === 'running')
    const c = await join(port, 'Steve'); await until(() => h.view(id).online === 1)
    await sleep(1600); assert.equal(h.view(id).status, 'running', 'con alguien dentro no se apaga')
    c.destroy(); await until(() => h.view(id).online === 0 && h.view(id).players.length === 0)
    await until(() => h.view(id).status === 'stopped', 6000, 'se apaga solo'); assert.deepEqual(stopped, [id])
    // sin política, nunca
    h.setPolicy(id, { autoStopMin: 0 }); await h.start(id); await until(() => h.view(id).status === 'running'); await sleep(1500); assert.equal(h.view(id).status, 'running')
  } finally { await stopAll(h) }
})

test('política «apagar si no hay nadie»: con un juego que no sabe contar jugadores NO se aplica (no se apaga a nadie por error)', async () => {
  const srv = tmp(); const script = path.join(srv, 's.js')
  fs.writeFileSync(script, "require('net').createServer((c) => c.on('error', () => {})).listen(+process.argv[2], '127.0.0.1')")
  const data = tmp(); const h = new GameHost({ dir: data, hooks: {}, limits: LIM }); const port = await freePort()
  try {
    const v = await h.create({ name: 'Genérico', dir: srv, file: process.execPath, kind: 'exe', args: [script, String(port)], port, start: true })
    h.setPolicy(v.id, { autoStopMin: 1 }); assert.equal(h.view(v.id).caps.count, false)
    await until(() => h.view(v.id).status === 'running'); await sleep(1500); assert.equal(h.view(v.id).status, 'running')
    assert.throws(() => h.options(v.id) || (() => { throw new Error('sin opciones') })(), /sin opciones/); assert.equal(h.playersInfo(v.id), null)
    h.command(v.id, 'cualquier cosa') // un juego sin hook también tiene consola
  } finally { await stopAll(h) }
})

test('política «reiniciar si se cae»: lo enciende otra vez tras una caída, no tras apagarlo la persona, y para tras demasiadas caídas seguidas', async () => {
  const { h, id } = await mk({ limits: { ...LIM, RESTART_MAX: 2 } })
  try {
    const restarts = []; h.on('restarting', (x) => restarts.push(x))
    await h.start(id); await until(() => h.view(id).status === 'running')
    await h.stop(id); await sleep(500); assert.equal(h.view(id).status, 'stopped'); assert.deepEqual(restarts, [], 'sin política no pasa nada')
    h.setPolicy(id, { autoRestart: true })
    await h.start(id); await until(() => h.view(id).status === 'running')
    await h.stop(id); await sleep(600); assert.equal(h.view(id).status, 'stopped', 'apagarlo a mano no es una caída'); assert.deepEqual(restarts, [])
    await h.start(id); await until(() => h.view(id).status === 'running')
    h._signal(id, 'SIGKILL') // «se cae»
    await until(() => restarts.length === 1, 4000, 'aviso de reinicio'); await until(() => h.view(id).status === 'running', 8000, 'otra vez encendido')
    assert.match(h.view(id).note || '', /vuelto a encender/)
    h._signal(id, 'SIGKILL'); await until(() => restarts.length === 2, 4000); await until(() => h.view(id).status === 'running', 8000)
    h._signal(id, 'SIGKILL'); await until(() => h.view(id).status === 'error', 4000); await sleep(800)
    assert.equal(h.view(id).status, 'error', 'a la tercera caída seguida no insiste'); assert.match(h.view(id).error, /demasiadas veces/); assert.equal(restarts.length, 2)
  } finally { await stopAll(h) }
})

test('si falla al arrancar (nunca llegó a estar encendido) no se reinicia en bucle', async () => {
  const { h, id, dir, port } = await mk()
  try {
    fs.rmSync(path.join(dir, 'server.jar')) // «ya no encuentro el archivo»
    const restarts = []; h.on('restarting', (x) => restarts.push(x))
    h.setPolicy(id, { autoRestart: true }); await h.start(id); await until(() => h.view(id).status === 'error'); await sleep(600)
    assert.deepEqual(restarts, []); assert.equal(h.view(id).status, 'error'); void port
  } finally { await stopAll(h) }
})
