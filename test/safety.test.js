'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { safetyCode } = require('../src/core/safety')

const id = () => crypto.randomBytes(32).toString('hex')

test('el código es de 6 grupos de 5 cifras y es el mismo en los dos equipos', () => {
  const a = id(); const b = id()
  const c = safetyCode(a, b)
  assert.match(c, /^(\d{5} ){5}\d{5}$/)
  assert.equal(safetyCode(b, a), c, 'da igual quién lo calcule')
  assert.equal(safetyCode(a, b), c, 'determinista')
})

test('cada pareja tiene el suyo: un intruso con otra clave obtiene otro código', () => {
  const a = id(); const b = id(); const intruso = id()
  assert.notEqual(safetyCode(a, b), safetyCode(a, intruso))
  assert.notEqual(safetyCode(a, b), safetyCode(intruso, b))
  const codes = new Set(Array.from({ length: 200 }, () => safetyCode(id(), id())))
  assert.equal(codes.size, 200, 'sin colisiones a simple vista')
})

test('rechaza identidades que no son claves', () => {
  assert.throws(() => safetyCode('abc', id()))
  assert.throws(() => safetyCode(id(), undefined))
  assert.throws(() => safetyCode(id().toUpperCase(), id()))
})
