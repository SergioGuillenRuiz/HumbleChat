'use strict'
// Encendido programado de servidores de juego: lógica pura (gamesched.js) y el gestor real (procesos y puertos de verdad, reloj inyectado).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const sched = require('../src/core/gamesched')
const fake = require('../src/core/games/fake')
const { GameHost, cleanPolicy } = require('../src/core/gamehost')

const ALL = 127
const at = (h, m = 0) => h * 60 + m
// 2026-06-08 es lunes (día 1 de JavaScript); la hora se construye en hora LOCAL, igual que hace el módulo
const D = (day, h, m = 0, s = 0) => new Date(2026, 5, day, h, m, s)

// ───────────── Lógica pura ─────────────
test('cleanSchedule: solo acepta lo que tiene sentido y con un valor malo se queda lo que había', () => {
  assert.deepEqual(sched.cleanSchedule(undefined), { on: false, days: 0, at: 1200, forMin: 0 })
  const base = sched.cleanSchedule({ on: true, days: 5, at: at(21, 30), forMin: 90 })
  assert.deepEqual(base, { on: true, days: 5, at: 1290, forMin: 90 })
  const bad = sched.cleanSchedule({ on: 'sí', days: 200, at: 1440, forMin: -1 }, base)
  assert.deepEqual(bad, base, 'fuera de rango o de otro tipo: no cambia nada')
  for (const v of [NaN, Infinity, 1.5, '3', null, {}, [], true]) assert.deepEqual(sched.cleanSchedule({ days: v, at: v, forMin: v }, base), base, 'valor raro: ' + JSON.stringify(v))
  assert.deepEqual(sched.cleanSchedule({ forMin: 0 }, base), { ...base, forMin: 0 }, 'un cero válido sí cambia')
  const f = sched.cleanSchedule({ on: true, days: 3 }); f.days = 9
  assert.equal(sched.DEFAULT.days, 0, 'devuelve una copia: el valor por defecto congelado no se toca')
  assert.equal(Object.keys(cleanPolicy({ schedule: { on: true, days: 1, at: 60, forMin: 0 } }).schedule).length, 4, 'cleanPolicy la guarda dentro de la política')
  assert.equal(cleanPolicy({ autoRestart: true }, cleanPolicy({ schedule: { on: true, days: 1 } })).schedule.on, true, 'otros cambios de política no la borran')
})

test('startDue: solo dentro de la ventana, solo los días elegidos y una sola vez por día y hora', () => {
  const s = sched.cleanSchedule({ on: true, days: 1 << 1, at: at(20), forMin: 0 }) // solo lunes, 20:00
  assert.equal(sched.startDue(s, D(8, 19, 59, 59), '').due, false, 'antes de la hora')
  const d = sched.startDue(s, D(8, 20, 0, 0), '')
  assert.equal(d.due, true); assert.equal(d.key, '2026-06-08@1200'); assert.equal(d.startMs, D(8, 20).getTime())
  assert.equal(sched.startDue(s, D(8, 20, 14, 59), '').due, true, 'dentro de la ventana de 15 minutos')
  assert.equal(sched.startDue(s, D(8, 20, 15, 0), '').due, false, 'pasada la ventana (Pchat abierto demasiado tarde: ese día no)')
  assert.equal(sched.startDue(s, D(8, 20, 3), d.key).due, false, 'ya atendida: no se repite')
  assert.equal(sched.startDue(s, D(9, 20, 1), '').due, false, 'martes no está elegido')
  assert.equal(sched.startDue(s, D(15, 20, 1), d.key).due, true, 'el lunes siguiente sí')
  assert.equal(sched.startDue({ ...s, on: false }, D(8, 20, 1), '').due, false, 'apagada')
  assert.equal(sched.startDue({ ...s, days: 0 }, D(8, 20, 1), '').due, false, 'sin ningún día')
  assert.equal(sched.startDue(null, D(8, 20, 1), '').due, false)
  assert.equal(sched.startDue(s, D(8, 20, 1), '2026-06-08@1260').due, true, 'si se cambia la hora, es otra programación')
})

test('startDue: la ventana cruza la medianoche, no es más larga que la duración y respeta el día de la hora (no el de ahora)', () => {
  const s = sched.cleanSchedule({ on: true, days: 1 << 1, at: at(23, 55), forMin: 0 }) // lunes 23:55
  const d = sched.startDue(s, D(9, 0, 5), '')
  assert.equal(d.due, true, 'martes 00:05 todavía es la ventana del lunes'); assert.equal(d.key, '2026-06-08@1435')
  assert.equal(sched.startDue(s, D(9, 0, 10), '').due, false)
  const corta = sched.cleanSchedule({ on: true, days: ALL, at: at(20), forMin: 5 }) // dura 5 min: no se enciende 6 minutos tarde
  assert.equal(sched.startDue(corta, D(8, 20, 4), '').due, true)
  assert.equal(sched.startDue(corta, D(8, 20, 6), '').due, false)
})

test('nextStart: el siguiente día elegido; hoy solo si aún no ha llegado la hora; nada si está apagada', () => {
  const s = sched.cleanSchedule({ on: true, days: (1 << 1) | (1 << 5), at: at(20) }) // lunes y viernes 20:00
  assert.equal(sched.nextStart(s, D(8, 18)), D(8, 20).getTime(), 'hoy, que es lunes, a las 20')
  assert.equal(sched.nextStart(s, D(8, 20, 0, 1)), D(12, 20).getTime(), 'ya pasó: el viernes')
  assert.equal(sched.nextStart(s, D(12, 21)), D(15, 20).getTime(), 'el lunes siguiente')
  assert.equal(sched.nextStart({ ...s, on: false }, D(8, 18)), null)
  assert.equal(sched.nextStart({ ...s, days: 0 }, D(8, 18)), null)
})

test('stopDue: no antes de la hora; con gente dentro espera el rato de cortesía; sin saber cuánta hay, apaga', () => {
  const stopAt = D(8, 23).getTime()
  const q = (now, extra) => sched.stopDue({ stopAt, now: now.getTime(), ...extra })
  assert.equal(q(D(8, 22, 59), { online: 0, known: true }), false)
  assert.equal(q(D(8, 23, 0), { online: 0, known: true }), true)
  assert.equal(q(D(8, 23, 10), { online: 3, known: true }), false, 'hay gente: espera')
  assert.equal(q(D(8, 23, 29, 59), { online: 3, known: true }), false)
  assert.equal(q(D(8, 23, 30, 0), { online: 3, known: true }), true, 'pasada la cortesía, se apaga igual')
  assert.equal(q(D(8, 23, 10), { online: 3, known: false }), true, 'el juego no cuenta gente: no se puede esperar a nadie')
  assert.equal(sched.stopDue({ stopAt: 0, now: 1 }), false)
  assert.equal(sched.stopDue({ stopAt: NaN, now: 1 }), false)
})

// ───────────── Con el gestor real: procesos y puertos de verdad, reloj inyectado ─────────────
const LIM = { START_MS: 8000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 150, POLICY_MS: 80, MIN_MS: 400, RESTART_MS: 100 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what); await sleep(25) } }
const canListen = (p) => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, '127.0.0.1', () => s.close(() => r(true))) })
async function freeRun() { for (let i = 0; i < 200; i++) { const p = 20000 + Math.floor(Math.random() * 10000); if ((await Promise.all([0, 1, 2, 3].map((k) => canListen(p + k)))).every(Boolean)) return p } throw new Error('sin puertos libres en el rango de pruebas') }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sched-'))
const hooks = { minecraft: fake, terraria: fake.terraria, factorio: fake.factorio }
const mk = (clock, dir) => new GameHost({ dir: dir || tmp(), hooks, limits: LIM, clock })
async function server(h, extra = {}) {
  const d = tmp(); const exe = path.join(d, process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'); fs.writeFileSync(exe, 'x')
  return h.create({ name: 'Programado', dir: d, file: exe, kind: 'exe', game: 'terraria', port: await freeRun(), start: false, ...extra })
}
const join = async (port, name) => { const c = net.connect({ host: '127.0.0.1', port }); await new Promise((r) => c.once('connect', r)); c.write(`hello ${name}\n`); c.on('error', () => {}); return c }
const settle = () => sleep(LIM.POLICY_MS * 5)

test('se enciende solo a la hora, una vez; apagarlo a mano dentro de la ventana no lo vuelve a encender; el registro lo recuerda tras reiniciar', async () => {
  let now = D(8, 19, 59, 50).getTime()
  const h = mk(() => now)
  let h2 = null
  try {
    const v = await server(h)
    const starts = []; h.on('schedstart', (id) => starts.push(id))
    h.setPolicy(v.id, { schedule: { on: true, days: ALL, at: at(20), forMin: 0 } })
    assert.equal(h.view(v.id).policy.schedule.on, true)
    assert.equal(h.view(v.id).nextStart, D(8, 20).getTime(), 'enseña cuándo toca')
    await settle(); assert.equal(h.view(v.id).status, 'stopped', 'antes de la hora no hace nada')
    now = D(8, 20, 0, 5).getTime()
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido por la programación')
    assert.deepEqual(starts, [v.id])
    await until(() => /programación/.test(h.view(v.id).note || ''), 3000, 'la nota dice por qué está encendido')
    await h.stop(v.id); await until(() => h.view(v.id).status === 'stopped', 5000, 'apagado a mano')
    now = D(8, 20, 3).getTime(); await settle()
    assert.equal(h.view(v.id).status, 'stopped', 'dentro de la misma ventana no se vuelve a encender')
    assert.equal(starts.length, 1)
    // tras reiniciar Pchat dentro de la ventana, tampoco (la última atendida está en el registro)
    await h.shutdown()
    h2 = mk(() => D(8, 20, 8).getTime(), h.dir)
    await settle(); assert.equal(h2.view(v.id).status, 'stopped', 'recordado en disco')
    // al día siguiente sí
    let tomorrow = D(9, 20, 0, 2).getTime(); h2.clock = () => tomorrow
    await until(() => h2.view(v.id).status === 'running', 8000, 'otro día, otra vez')
  } finally { await h.shutdown().catch(() => {}); await h2?.shutdown().catch(() => {}) }
})

test('activar o cambiar la programación con la hora ya pasada NO enciende nada por sorpresa; la de mañana sí', async () => {
  let now = D(8, 20, 5).getTime()
  const h = mk(() => now)
  try {
    const v = await server(h)
    h.setPolicy(v.id, { schedule: { on: true, days: ALL, at: at(20), forMin: 0 } })
    await settle(); assert.equal(h.view(v.id).status, 'stopped', 'la hora de hoy ya pasó cuando se activó: vale desde mañana')
    assert.equal(h.view(v.id).nextStart, D(9, 20).getTime())
    // cambiar la hora a una que ya está en la ventana tampoco enciende
    h.setPolicy(v.id, { schedule: { at: at(19, 55) } })
    await settle(); assert.equal(h.view(v.id).status, 'stopped')
    // pero una hora futura de hoy sí se cumple
    h.setPolicy(v.id, { schedule: { at: at(21) } })
    now = D(8, 21, 0, 3).getTime()
    await until(() => h.view(v.id).status === 'running', 8000, 'la nueva hora llega y enciende')
  } finally { await h.shutdown().catch(() => {}) }
})

test('si estaba ya encendido a la hora, no se toca ni se apagará solo después; y si falla, lo dice sin insistir', async () => {
  let now = D(8, 19, 59).getTime()
  const h = mk(() => now)
  try {
    const v = await server(h)
    h.setPolicy(v.id, { schedule: { on: true, days: ALL, at: at(20), forMin: 30 } })
    await h.start(v.id); await until(() => h.view(v.id).status === 'running', 8000, 'encendido a mano')
    const starts = []; h.on('schedstart', (id) => starts.push(id))
    now = D(8, 20, 1).getTime(); await settle()
    now = D(8, 21, 0).getTime(); await settle()
    assert.equal(h.view(v.id).status, 'running', 'lo encendió la persona: la hora de apagar de la programación no es suya')
    assert.deepEqual(starts, [], 'ni siquiera cuenta como encendido programado')
    await h.stop(v.id)
    // sin hueco para otro servidor encendido, falla con un aviso y no insiste cada vez
    const a = await server(h); const b = await server(h); const c = await server(h)
    h.setPolicy(c.id, { schedule: { on: true, days: ALL, at: at(22), forMin: 0 } })
    now = D(8, 21, 55).getTime()
    await h.start(a.id); await h.start(b.id)
    await until(() => h.view(a.id).status === 'running' && h.view(b.id).status === 'running', 8000, 'dos encendidos (el máximo)')
    now = D(8, 22, 0, 4).getTime()
    await until(() => /no pudo encenderlo/.test(h.view(c.id).note || ''), 5000, 'aviso de que no pudo')
    assert.equal(h.view(c.id).status, 'stopped')
    const note = h.view(c.id).note; await settle(); assert.equal(h.view(c.id).note, note, 'no vuelve a intentarlo en la misma ventana')
  } finally { await h.shutdown().catch(() => {}) }
})

test('con duración, apaga lo que encendió ella; con gente dentro espera el rato de cortesía; apagarlo a mano antes no deja nada pendiente', async () => {
  let now = D(8, 19, 59, 58).getTime()
  const h = mk(() => now)
  let p = null
  try {
    const v = await server(h)
    const stops = []; h.on('schedstop', (id) => stops.push(id))
    h.setPolicy(v.id, { schedule: { on: true, days: ALL, at: at(20), forMin: 60 } })
    now = D(8, 20, 0, 3).getTime()
    await until(() => h.view(v.id).status === 'running', 8000, 'encendido')
    await until(() => /programación/.test(h.view(v.id).note || ''), 3000, 'encendido por la programación')
    p = await join(h.view(v.id).port, 'Dani'); await until(() => h.view(v.id).players.includes('Dani'), 4000, 'Dani dentro')
    now = D(8, 20, 59).getTime(); await settle(); assert.equal(h.view(v.id).status, 'running', 'aún no es la hora de apagar')
    now = D(8, 21, 0, 2).getTime(); await settle()
    assert.equal(h.view(v.id).status, 'running', 'es la hora pero Dani está dentro: espera')
    assert.deepEqual(stops, [])
    now = D(8, 21, 20).getTime(); await settle(); assert.equal(h.view(v.id).status, 'running', 'dentro de los 30 minutos de cortesía')
    p.destroy(); await until(() => h.view(v.id).players.length === 0, 4000, 'Dani se fue')
    await until(() => h.view(v.id).status === 'stopped', 8000, 'sin nadie, se apaga')
    assert.deepEqual(stops, [v.id])
    // otro día: lo apaga la persona a mano antes de la hora y luego lo enciende ella: ya no es «de la programación»
    now = D(9, 20, 0, 3).getTime()
    await until(() => h.view(v.id).status === 'running', 8000, 'otro día')
    await h.stop(v.id); await until(() => h.view(v.id).status === 'stopped', 5000, 'apagado a mano')
    await h.start(v.id); await until(() => h.view(v.id).status === 'running', 8000, 'encendido a mano')
    now = D(9, 22, 0).getTime(); await settle()
    assert.equal(h.view(v.id).status, 'running', 'lo encendió la persona: la programación no lo apaga')
    assert.equal(stops.length, 1)
  } finally { p?.destroy(); await h.shutdown().catch(() => {}) }
})

test('un registro hostil con la programación rota no tumba nada: cae a los valores por defecto', async () => {
  const dir = tmp()
  const d = tmp(); const exe = path.join(d, 'TerrariaServer.bin.x86_64'); fs.writeFileSync(exe, 'x')
  const rec = (id, policy, schedLast) => ({ id, name: 'X', game: 'terraria', dir: d, file: exe, kind: 'exe', port: 20100, protos: ['tcp'], policy, schedLast })
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ v: 2, servers: [
    rec('aaaaaaaaaaaa', { schedule: { on: 'yes', days: 9999, at: -5, forMin: 'x' } }, 'x'.repeat(500)),
    rec('bbbbbbbbbbbb', { schedule: 7 }, 5),
    rec('cccccccccccc', { schedule: { on: true, days: 2, at: 60, forMin: 0 } }, '2026-06-08@60')
  ] }))
  const h = mk(() => Date.now(), dir)
  try {
    assert.deepEqual(h.view('aaaaaaaaaaaa').policy.schedule, { on: false, days: 0, at: 1200, forMin: 0 })
    assert.deepEqual(h.view('bbbbbbbbbbbb').policy.schedule, { on: false, days: 0, at: 1200, forMin: 0 })
    assert.deepEqual(h.view('cccccccccccc').policy.schedule, { on: true, days: 2, at: 60, forMin: 0 })
    assert.equal(h.recs.get('aaaaaaaaaaaa').schedLast, '', 'una clave que no tiene la forma esperada se descarta')
    assert.equal(h.recs.get('cccccccccccc').schedLast, '2026-06-08@60')
  } finally { await h.shutdown().catch(() => {}) }
})
