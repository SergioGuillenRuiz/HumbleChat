'use strict'
// Reparto de un secreto en partes (Shamir) sobre GF(2^8): con `k` de las `n` partes se recupera el secreto y con menos de `k` no se
// sabe NADA de él (ni un bit: cada byte del secreto es el término independiente de un polinomio de grado k-1 con el resto de
// coeficientes al azar, y con k-1 puntos todos los valores del secreto son igual de probables).
//
// Cuerpo de Rijndael: polinomio 0x11B, generador 3. Los puntos son x = 1…n (el 0 es el secreto). Sin dependencias.
const crypto = require('crypto')

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
;(() => {
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0) // x · 3 = (x · 2) ⊕ x
    x &= 0xff
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0)
const div = (a, b) => { if (!b) throw new RangeError('división por cero'); return a ? EXP[LOG[a] + 255 - LOG[b]] : 0 }

const MAX_SECRET = 1024

/**
 * Reparte `secret` en `n` partes de las que bastan `k`.
 * @param {Buffer} secret
 * @param {number} k partes necesarias (2 ≤ k ≤ n)
 * @param {number} n partes (≤ 255)
 * @param {(len:number) => Buffer} [rand] fuente de aleatoriedad (solo se cambia en pruebas)
 * @returns {Array<{x:number, y:Buffer}>}
 */
function split(secret, k, n, rand = crypto.randomBytes) {
  if (!Buffer.isBuffer(secret) || secret.length < 1 || secret.length > MAX_SECRET) throw new RangeError('el secreto debe ser un Buffer de 1 a ' + MAX_SECRET + ' bytes')
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 2 || n < k || n > 255) throw new RangeError('hace falta 2 ≤ k ≤ n ≤ 255')
  const len = secret.length
  const r = rand(len * (k - 1))
  if (!Buffer.isBuffer(r) || r.length !== len * (k - 1)) throw new RangeError('la fuente de aleatoriedad devolvió otra cantidad de bytes')
  const out = Array.from({ length: n }, (_, i) => ({ x: i + 1, y: Buffer.alloc(len) }))
  for (let b = 0; b < len; b++) {
    for (const s of out) { // Horner: c0 + x(c1 + x(c2 + …))
      let acc = 0
      for (let j = k - 1; j >= 1; j--) acc = mul(acc ^ r[b * (k - 1) + (j - 1)], s.x)
      s.y[b] = acc ^ secret[b]
    }
  }
  return out
}

/**
 * Recupera el secreto con las partes dadas (interpolación de Lagrange en x = 0). Con menos partes de las necesarias devuelve un valor
 * cualquiera (no se puede saber): quien llama comprueba el resultado (aquí, con el cifrado autenticado de la copia).
 * @param {Array<{x:number, y:Buffer}>} shares
 * @returns {Buffer}
 */
function combine(shares) {
  if (!Array.isArray(shares) || shares.length < 1 || shares.length > 255) throw new RangeError('partes no válidas')
  const len = shares[0].y?.length
  const seen = new Set()
  for (const s of shares) {
    if (!s || !Number.isInteger(s.x) || s.x < 1 || s.x > 255 || !Buffer.isBuffer(s.y) || s.y.length !== len || !len) throw new RangeError('parte no válida')
    if (seen.has(s.x)) throw new RangeError('parte repetida')
    seen.add(s.x)
  }
  const out = Buffer.alloc(len)
  for (let i = 0; i < shares.length; i++) {
    let l = 1 // l_i(0) = Π_{j≠i} x_j / (x_i ⊕ x_j)
    for (let j = 0; j < shares.length; j++) if (j !== i) l = mul(l, div(shares[j].x, shares[i].x ^ shares[j].x))
    for (let b = 0; b < len; b++) out[b] ^= mul(shares[i].y[b], l)
  }
  return out
}

module.exports = { split, combine, mul, div, EXP, LOG }
