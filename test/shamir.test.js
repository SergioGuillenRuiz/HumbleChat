'use strict'
// Shamir sobre GF(256): vectores de una implementación INDEPENDIENTE (Python, sin tablas), todos los subconjuntos, y que con menos de k
// partes no se sepa nada.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { split, combine, mul, div, EXP, LOG } = require('../src/core/shamir')

const SECRET = Buffer.from('0a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20212223242526272829', 'hex')
const R = Buffer.from('0d141b222930373e454c535a61686f767d848b9299a0a7aeb5bcc3cad1d8dfe6edf4fb020910171e252c333a41484f565d646b727980878e959ca3aab1b8bfc6', 'hex')
const VEC = [
  '1332150407061908eb0a2d1c1f1e112003e20514171629381b3add2c2f2e2150',
  '40b59e9bafda690cce608bcea18fec0926fe4e4be49199fc1326e03e51e48779',
  '598c8792a6d360153779b2c7a886e5303f075742ed9890e52a3f193758ed8e00',
  '6571851cad8f559765eaa8b1c1225eaa5afa23ba7c5ed31157f5033747d3af37',
  '7c489c15a4865c8e9cf391b8c82b579343033ab37557da086eecfa3e4edaa64e'
]

function subsets(arr, k) {
  const out = []
  const go = (start, cur) => { if (cur.length === k) return out.push(cur.slice()); for (let i = start; i < arr.length; i++) { cur.push(arr[i]); go(i + 1, cur); cur.pop() } }
  go(0, [])
  return out
}

test('el cuerpo GF(256) cumple las leyes (todas las parejas): tablas, producto, división, inverso y distributiva', () => {
  const slow = (a, b) => { let p = 0; for (let i = 0; i < 8; i++) { if (b & 1) p ^= a; const hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b; b >>= 1 } return p }
  for (let a = 0; a < 256; a++) for (let b = 0; b < 256; b++) assert.equal(mul(a, b), slow(a, b), `${a}·${b}`)
  for (let a = 1; a < 256; a++) { assert.equal(mul(a, div(1, a)), 1); assert.equal(div(a, a), 1) }
  for (let i = 0; i < 2000; i++) { const [a, b, c] = crypto.randomBytes(3); assert.equal(mul(a, b ^ c), mul(a, b) ^ mul(a, c)) }
  assert.throws(() => div(5, 0), RangeError)
  assert.equal(new Set(Array.from(EXP.subarray(0, 255))).size, 255, 'el generador recorre todo el grupo')
  assert.equal(LOG[1], 0)
})

test('las partes coinciden con los vectores de la implementación independiente (k=3, n=5)', () => {
  const parts = split(SECRET, 3, 5, () => R)
  assert.deepEqual(parts.map((p) => p.x), [1, 2, 3, 4, 5])
  assert.deepEqual(parts.map((p) => p.y.toString('hex')), VEC)
  for (const idx of subsets([0, 1, 2, 3, 4], 3)) assert.equal(combine(idx.map((i) => ({ x: i + 1, y: Buffer.from(VEC[i], 'hex') }))).toString('hex'), SECRET.toString('hex'), 'con las partes ' + idx.map((i) => i + 1))
})

test('con cualquier k partes (o más) se recupera el secreto, para todos los k y n posibles hasta 7', () => {
  for (let n = 2; n <= 7; n++) for (let k = 2; k <= n; k++) {
    const secret = crypto.randomBytes(32)
    const parts = split(secret, k, n)
    for (const sub of subsets(parts, k)) assert.ok(combine(sub).equals(secret), `k=${k} n=${n}`)
    assert.ok(combine(parts).equals(secret), 'con todas (más de k) también')
    assert.ok(combine(parts.slice(0, k + (n > k ? 1 : 0))).equals(secret))
  }
})

test('con menos de k partes sale otra cosa (y se detecta al comprobar el resultado), y una parte alterada da otro secreto', () => {
  const secret = crypto.randomBytes(32)
  const parts = split(secret, 4, 6)
  for (const sub of subsets(parts, 3)) assert.ok(!combine(sub).equals(secret), 'tres de cuatro necesarias no bastan')
  const bad = parts.slice(0, 4).map((p) => ({ x: p.x, y: Buffer.from(p.y) }))
  bad[2].y[7] ^= 1
  assert.ok(!combine(bad).equals(secret))
  const wrongX = parts.slice(0, 4).map((p, i) => ({ x: i === 1 ? 9 : p.x, y: p.y }))
  assert.ok(!combine(wrongX).equals(secret))
})

test('SECRETO PERFECTO: cada parte suelta (y k-1 partes) es uniforme e independiente del secreto', () => {
  // 20.000 repartos 3-de-5 con DOS secretos distintos: la distribución de lo que ve quien tiene 2 partes es la misma (χ² sobre un byte)
  const N = 20000
  const hist = (secret) => { const h = new Array(256).fill(0); for (let i = 0; i < N; i++) { const p = split(secret, 3, 5); h[p[0].y[0] ^ p[3].y[0]]++ } return h }
  const a = hist(Buffer.alloc(1, 0x00)); const b = hist(Buffer.alloc(1, 0xff))
  const exp = N / 256
  const chi = (h) => h.reduce((s, c) => s + (c - exp) ** 2 / exp, 0)
  // 255 grados de libertad: media 255, desviación ~22,6; con 6 sigmas de margen no hay falsos positivos
  assert.ok(chi(a) < 255 + 6 * 22.6, 'secreto 0x00 uniforme: χ²=' + chi(a))
  assert.ok(chi(b) < 255 + 6 * 22.6, 'secreto 0xff uniforme: χ²=' + chi(b))
  // y con UNA parte, un solo byte: todos los valores aparecen
  const seen = new Set(); for (let i = 0; i < 6000; i++) seen.add(split(Buffer.alloc(1, 0x42), 2, 3)[0].y[0])
  assert.equal(seen.size, 256)
})

test('con k-1 partes TODOS los secretos son posibles: para cada valor candidato existe un polinomio que cuadra', () => {
  const secret = Buffer.from([0x5a])
  const [p1, p2] = split(secret, 3, 5)
  // para cada candidato s, el polinomio c0=s con p1 y p2 fijos tiene solución (sistema 2×2 invertible en GF(256)): se comprueba reconstruyendo con una tercera parte inventada
  const candidates = new Set()
  for (let y3 = 0; y3 < 256; y3++) candidates.add(combine([p1, p2, { x: 3, y: Buffer.from([y3]) }])[0])
  assert.equal(candidates.size, 256, 'con dos partes (de tres necesarias) el secreto puede ser cualquiera')
})

test('entradas no válidas se rechazan, sin tumbar nada', () => {
  const ok = Buffer.alloc(32, 1)
  for (const [s, k, n] of [[ok, 1, 3], [ok, 4, 3], [ok, 2, 256], [ok, 2.5, 4], [ok, '2', 3], [Buffer.alloc(0), 2, 3], [Buffer.alloc(2000), 2, 3], ['texto', 2, 3], [null, 2, 3]]) assert.throws(() => split(s, k, n), RangeError, JSON.stringify([k, n]))
  assert.throws(() => split(ok, 3, 5, () => Buffer.alloc(3)), RangeError, 'la fuente de azar debe dar lo pedido')
  const parts = split(ok, 2, 3)
  assert.throws(() => combine([]), RangeError)
  assert.throws(() => combine(null), RangeError)
  assert.throws(() => combine([parts[0], parts[0]]), /repetida/)
  assert.throws(() => combine([parts[0], { x: 0, y: parts[1].y }]), RangeError)
  assert.throws(() => combine([parts[0], { x: 256, y: parts[1].y }]), RangeError)
  assert.throws(() => combine([parts[0], { x: 2, y: Buffer.alloc(5) }]), RangeError, 'longitudes distintas')
  assert.throws(() => combine([parts[0], { x: 2, y: 'abc' }]), RangeError)
  assert.throws(() => combine([parts[0], null]), RangeError)
  assert.equal(combine([parts[0]]).length, 32)
})

test('la aleatoriedad de las partes viene del sistema: dos repartos del mismo secreto no se parecen', () => {
  const s = crypto.randomBytes(32)
  const a = split(s, 3, 5); const b = split(s, 3, 5)
  for (let i = 0; i < 5; i++) assert.ok(!a[i].y.equals(b[i].y))
  assert.ok(a.every((p) => !p.y.equals(s)), 'ninguna parte es el secreto')
})
