'use strict'
// Silenciar salas, canales y directos: niveles, herencia, conteo de lo no leído de otras salas y limpieza.
const test = require('node:test')
const assert = require('node:assert/strict')

const load = () => import('../src/renderer/mutelogic.js')

test('por defecto todo cuenta; el nivel de la sala se hereda en sus canales', async () => {
  const { levelOf, counts } = await load()
  assert.equal(levelOf({}, 'r1', 'general'), 'all')
  assert.equal(levelOf(undefined, 'r1'), 'all')
  const m = { r1: 'mentions' }
  assert.equal(levelOf(m, 'r1'), 'mentions')
  assert.equal(levelOf(m, 'r1', 'general'), 'mentions')
  assert.equal(levelOf(m, 'r2', 'general'), 'all', 'otra sala no se ve afectada')
  assert.equal(counts('all', false), true)
  assert.equal(counts('mentions', false), false)
  assert.equal(counts('mentions', true), true)
  assert.equal(counts('off', true), false)
})

test('un canal fija su propio nivel, que gana al de la sala (también para des-silenciar)', async () => {
  const { levelOf } = await load()
  const m = { r1: 'off', 'r1|general': 'all', 'r1|ruido': 'mentions' }
  assert.equal(levelOf(m, 'r1', 'general'), 'all')
  assert.equal(levelOf(m, 'r1', 'ruido'), 'mentions')
  assert.equal(levelOf(m, 'r1', 'otro'), 'off')
  assert.equal(levelOf(m, 'r1', 'dm:abc'), 'off', 'un directo sin nivel propio hereda de la sala')
  assert.equal(levelOf({ 'r1|dm:abc': 'all', r1: 'off' }, 'r1', 'dm:abc'), 'all')
})

test('withLevel no muta, guarda lo necesario y borra al volver a heredar', async () => {
  const { withLevel } = await load()
  const base = Object.freeze({})
  const a = withLevel(base, 'r1', null, 'off')
  assert.deepEqual(a, { r1: 'off' })
  assert.deepEqual(withLevel(a, 'r1', null, 'all'), {}, 'en una sala, «todo» es lo normal: no se guarda')
  const b = withLevel(a, 'r1', 'general', 'all')
  assert.deepEqual(b, { r1: 'off', 'r1|general': 'all' }, 'en un canal, «todo» sí se guarda (des-silencia)')
  assert.deepEqual(withLevel(b, 'r1', 'general', null), { r1: 'off' }, 'null = heredar')
  assert.deepEqual(withLevel(a, 'r1', 'x', 'raro'), { r1: 'off' }, 'un nivel inválido se ignora')
})

test('prune quita salas que ya no existen y niveles inválidos', async () => {
  const { prune } = await load()
  assert.deepEqual(prune({ r1: 'off', 'r1|a': 'mentions', r2: 'off', r3: 'raro' }, ['r1', 'r3']), { r1: 'off', 'r1|a': 'mentions' })
  assert.deepEqual(prune(null, ['r1']), {})
})

test('roomCounts: lo no leído de otras salas respeta el nivel de cada canal', async () => {
  const { roomCounts } = await load()
  const r = { id: 'r1', unread: 7, mentions: 1, chans: { general: [3, 0], ruido: [4, 1] } }
  assert.deepEqual(roomCounts({}, r), { unread: 7, mentions: 1 })
  assert.deepEqual(roomCounts({ 'r1|ruido': 'off' }, r), { unread: 3, mentions: 0 }, 'un canal en «nada» no cuenta ni sus menciones')
  assert.deepEqual(roomCounts({ 'r1|ruido': 'mentions' }, r), { unread: 4, mentions: 1 }, 'solo cuentan sus menciones')
  assert.deepEqual(roomCounts({ r1: 'mentions' }, r), { unread: 1, mentions: 1 })
  assert.deepEqual(roomCounts({ r1: 'off' }, r), { unread: 0, mentions: 0 })
  assert.deepEqual(roomCounts({ r1: 'off', 'r1|general': 'all' }, r), { unread: 3, mentions: 0 }, 'un canal puede des-silenciarse dentro de una sala callada')
})

test('roomCounts sin desglose por canal usa los totales de la sala', async () => {
  const { roomCounts } = await load()
  const r = { id: 'r1', unread: 5, mentions: 2 }
  assert.deepEqual(roomCounts({}, r), { unread: 5, mentions: 2 })
  assert.deepEqual(roomCounts({ r1: 'mentions' }, r), { unread: 2, mentions: 2 })
  assert.deepEqual(roomCounts({ r1: 'off' }, r), { unread: 0, mentions: 0 })
})
