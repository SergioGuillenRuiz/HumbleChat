'use strict'
// Nombres que no se pueden confundir: clave, choques y desambiguación.
const test = require('node:test')
const assert = require('node:assert/strict')

const load = () => import('../src/renderer/namelogic.js')
const m = (id, name) => ({ id: id.repeat(64).slice(0, 64), name })

test('mayúsculas, tildes, espacios y signos no distinguen un nombre', async () => {
  const { nameKey } = await load()
  for (const v of ['ana', 'ANA', 'Aná', 'A n a', 'a.n_a', ' Ana ', 'ａｎａ', 'A​na']) assert.equal(nameKey(v), nameKey('Ana'), JSON.stringify(v))
  assert.notEqual(nameKey('Ana'), nameKey('Anaa'))
  assert.notEqual(nameKey('Ana'), nameKey('Alba'))
})

test('letras que se parecen cuentan como la misma: 0/o, 1/l/i, rn/m, cirílico y griego', async () => {
  const { nameKey } = await load()
  assert.equal(nameKey('Pablo'), nameKey('P4bl0'))
  assert.equal(nameKey('Marina'), nameKey('Mar1na'))
  assert.equal(nameKey('Mario'), nameKey('Marlo'))
  assert.equal(nameKey('Carmen'), nameKey('Carrnen'))
  assert.equal(nameKey('Ana'), nameKey('Аna'), 'А cirílica')
  assert.equal(nameKey('Oscar'), nameKey('Οscar'), 'O griega')
  assert.equal(nameKey('Ilan'), nameKey('llan'))
})

test('un nombre sin letras ni cifras no choca con nadie', async () => {
  const { nameKey, clashes } = await load()
  assert.equal(nameKey('😀 ✨'), '')
  assert.deepEqual(clashes('😀', [m('a', '✨'), m('b', '!!!')]), [])
})

test('clashes encuentra a quien se parece, sin contarse a sí mismo', async () => {
  const { clashes } = await load()
  const list = [m('a', 'Ana'), m('b', 'Beto'), m('c', 'Carla')]
  assert.deepEqual(clashes('ANA', list).map((x) => x.name), ['Ana'])
  assert.deepEqual(clashes('Ana', list, list[0].id), [], 'mi propio nombre no choca conmigo')
  assert.deepEqual(clashes('Dani', list), [])
})

test('disambiguate añade #id a todos los que chocan y a nadie más', async () => {
  const { disambiguate, rawName } = await load()
  const out = disambiguate([m('a', 'Ana'), m('b', 'Beto'), m('c', 'ANA'), m('d', 'Beto2')])
  assert.equal(out[0].name, 'Ana #aaaa')
  assert.equal(out[2].name, 'ANA #cccc')
  assert.equal(out[1].name, 'Beto')
  assert.equal(out[3].name, 'Beto2')
  assert.equal(rawName(out[0]), 'Ana', 'el nombre original se conserva')
  assert.equal(new Set(out.map((x) => x.name)).size, 4, 'nunca quedan dos iguales')
  // si se vuelve a pasar la lista ya ajustada no se acumulan sufijos
  assert.deepEqual(disambiguate(out).map((x) => x.name), out.map((x) => x.name))
})
