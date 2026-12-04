'use strict'
// Lógica pura del panel de un servidor (src/renderer/serverlogic.js): tiempos legibles, color de las líneas de la consola, quién puede entrar.
const { test } = require('node:test')
const assert = require('node:assert/strict')

let L
test.before(async () => { L = await import('../src/renderer/serverlogic.js') })

test('fmtDur: minutos, horas y días', () => {
  assert.equal(L.fmtDur(0), 'menos de 1 min')
  assert.equal(L.fmtDur(59_000), 'menos de 1 min')
  assert.equal(L.fmtDur(59_000, true), '< 1 min')
  assert.equal(L.fmtDur(3 * 60_000, true), '3 min')
  assert.equal(L.fmtDur(3 * 60_000), '3 min')
  assert.equal(L.fmtDur(125 * 60_000), '2 h 5 min')
  assert.equal(L.fmtDur((26 * 60) * 60_000), '1 d 2 h')
  for (const bad of [-5, NaN, undefined, null, 'x']) assert.equal(L.fmtDur(bad), 'menos de 1 min', String(bad))
})

test('ago: relativo con ahora inyectable', () => {
  const now = 1_700_000_000_000
  assert.equal(L.ago(now - 10_000, now), 'ahora mismo')
  assert.equal(L.ago(now - 5 * 60_000, now), 'hace 5 min')
  assert.equal(L.ago(now - 3 * 3_600_000, now), 'hace 3 h')
  assert.equal(L.ago(now - 86_400_000, now), 'hace 1 día')
  assert.equal(L.ago(now - 4 * 86_400_000, now), 'hace 4 días')
})

test('classifyLine: órdenes propias, errores, avisos y buenas noticias; quita los colores de terminal', () => {
  assert.deepEqual(L.classifyLine('› list'), { kind: 'cmd', text: 'list' })
  assert.equal(L.classifyLine('[12:00:00] [Server thread/ERROR]: algo').kind, 'err')
  assert.equal(L.classifyLine('java.lang.NullPointerException').kind, 'err')
  assert.equal(L.classifyLine('[12:00:00] [Server thread/WARN]: lento').kind, 'warn')
  assert.equal(L.classifyLine('Done (3.2s)! For help, type "help"').kind, 'ok')
  assert.equal(L.classifyLine('Beto joined the game').kind, 'ok')
  assert.equal(L.classifyLine('Saved the game').kind, 'ok')
  assert.equal(L.classifyLine('[12:00:00] [Server thread/INFO]: nada especial').kind, '')
  assert.deepEqual(L.classifyLine('\u001b[31mrojo\u001b[0m'), { kind: '', text: 'rojo' })
  // una línea que EMPIEZA por «› » solo la escribe el proceso principal al enviar una orden; en medio de la línea no cuenta
  assert.equal(L.classifyLine('texto › list').kind, '')
  assert.equal(L.classifyLine(undefined).text, 'undefined')
})

test('withValue: un select nunca se queda sin su valor guardado', () => {
  assert.deepEqual(L.withValue([30, 5, 10], 7), [5, 7, 10, 30])
  assert.deepEqual(L.withValue([5, 10], 10), [5, 10])
  assert.deepEqual(L.withValue([5, 10], NaN), [5, 10])
})

test('validPlayer: solo nombres de Minecraft', () => {
  for (const ok of ['Ana', 'a_b.c', 'X'.repeat(20), '1234']) assert.ok(L.validPlayer(ok), ok)
  for (const bad of ['', ' ', 'a b', 'ñu', 'X'.repeat(21), 'a;b', '../x', null, 5, '@a']) assert.ok(!L.validPlayer(bad), String(bad))
})

test('quién puede entrar: tocar a alguien lo quita o lo pone; al elegir personas se parte de todas', () => {
  assert.deepEqual(L.toggleAllow(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(L.toggleAllow(['a'], 'c'), ['a', 'c'])
  assert.deepEqual(L.toggleAllow([], 'x'), ['x'])
  assert.deepEqual(L.startAllow([], ['a', 'b']), ['a', 'b'], 'sin lista previa parte de TODAS (no se corta a nadie sin querer)')
  assert.deepEqual(L.startAllow(['b'], ['a', 'b']), ['b'], 'con lista previa se respeta')
  const m = ['a']; const r = L.startAllow([], m); r.push('z'); assert.deepEqual(m, ['a'], 'devuelve una copia')
})

test('backupSummary: una frase con lo que hay activado', () => {
  assert.equal(L.backupSummary({ backupEveryH: 0, backupOnStop: false, backupKeep: 5 }), '')
  assert.equal(L.backupSummary(null), '')
  assert.equal(L.backupSummary({ backupEveryH: 1, backupOnStop: false, backupKeep: 3 }), 'cada 1 hora · se guardan las últimas 3')
  assert.equal(L.backupSummary({ backupEveryH: 6, backupOnStop: true, backupKeep: 5 }), 'cada 6 horas · una al apagarlo · se guardan las últimas 5')
  assert.equal(L.backupSummary({ backupEveryH: 0, backupOnStop: true, backupKeep: 2 }), 'una al apagarlo · se guardan las últimas 2')
})
