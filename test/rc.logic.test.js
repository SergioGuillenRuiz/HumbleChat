'use strict'
// Control remoto — la parte pura del controlador (rclogic.js, un módulo ESM de la interfaz).
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../src/core/rcproto')
const load = () => import('../src/renderer/rclogic.js')

test('la zona de imagen del vídeo respeta las barras negras', async () => {
  const L = await load()
  assert.deepEqual(L.contentRect(1000, 500, 1920, 1080), { x: (1000 - 500 * 1920 / 1080) / 2, y: 0, w: 500 * 1920 / 1080, h: 500 })
  const r = L.contentRect(800, 800, 1920, 1080)
  assert.equal(r.x, 0); assert.ok(Math.abs(r.h - 450) < 1e-9); assert.ok(Math.abs(r.y - 175) < 1e-9)
  for (const bad of [[0, 5, 1, 1], [5, 0, 1, 1], [5, 5, 0, 1], [5, 5, 1, 0], [NaN, 5, 1, 1], [5, 5, -1, 1]]) assert.equal(L.contentRect(...bad), null)
})

test('el puntero sobre las barras no manda nada; dentro, coordenadas exactas de 0 a 1', async () => {
  const L = await load()
  const rect = L.contentRect(1000, 1000, 1920, 1080) // imagen de 1000×562,5 centrada
  assert.equal(L.toUnit(500, 10, rect), null)
  assert.equal(L.toUnit(500, 990, rect), null)
  assert.deepEqual(L.toUnit(rect.x, rect.y, rect), { x: 0, y: 0 })
  const edge = L.toUnit(rect.x + rect.w, rect.y + rect.h, rect)
  assert.ok(edge && Math.abs(edge.x - 1) < 1e-9 && Math.abs(edge.y - 1) < 1e-9, 'el borde exacto cuenta como dentro')
  assert.equal(L.toUnit(rect.x + rect.w + 1, rect.y + 5, rect), null, 'un píxel fuera, no')
  const c = L.toUnit(500, 500, rect); assert.ok(Math.abs(c.x - 0.5) < 1e-9 && Math.abs(c.y - 0.5) < 1e-9)
  assert.deepEqual(L.toUnit(-100, 5000, rect, true), { x: 0, y: 1 }, 'con clamp se recorta al borde')
  assert.equal(L.toUnit(NaN, 1, rect), null); assert.equal(L.toUnit(1, 1, null), null)
  // y lo que sale siempre es válido para el protocolo
  for (const [px, py] of [[0, 0], [250, 500], [999, 999]]) { const u = L.toUnit(px, py, rect, true); assert.ok(P.cleanEvent({ e: 'm', x: u.x, y: u.y })) }
})

test('rueda: pasos enteros acotados y con el signo del navegador', async () => {
  const L = await load()
  assert.equal(L.wheelSteps(100), 1); assert.equal(L.wheelSteps(-100), -1); assert.equal(L.wheelSteps(1), 1, 'un roce mínimo ya es un paso')
  assert.equal(L.wheelSteps(250), 3); assert.equal(L.wheelSteps(1e9), 10); assert.equal(L.wheelSteps(-1e9), -10)
  assert.equal(L.wheelSteps(3, 1), 1); assert.equal(L.wheelSteps(1, 2), 1); assert.equal(L.wheelSteps(0), 0); assert.equal(L.wheelSteps(NaN), 0); assert.equal(L.wheelSteps(Infinity), 0)
  for (const d of [1, 50, 99, 100, 101, 1000, -7]) assert.ok(P.cleanEvent({ e: 'w', dx: 0, dy: L.wheelSteps(d) }), String(d))
})

test('botones y atajo de salida', async () => {
  const L = await load()
  assert.deepEqual([0, 1, 2, 3, 4, -1, null].map(L.mouseButton), [0, 1, 2, null, null, null, null])
  assert.equal(L.isExitChord({ code: 'Escape', ctrlKey: true, altKey: true, shiftKey: true }), true)
  assert.equal(L.isExitChord({ code: 'Escape', ctrlKey: true, altKey: true, shiftKey: false }), false)
  assert.equal(L.isExitChord({ code: 'KeyA', ctrlKey: true, altKey: true, shiftKey: true }), false)
})

test('cola: los movimientos seguidos se funden, el orden de lo demás se conserva y no crece sin límite', async () => {
  const L = await load()
  const q = new L.EventQueue(4)
  q.move(0.1, 0.1); q.move(0.2, 0.2); q.move(0.3, 0.3)
  q.push({ e: 'd', b: 0, x: 0.3, y: 0.3 })
  q.move(0.4, 0.4); q.move(0.5, 0.5)
  q.push({ e: 'u', b: 0, x: 0.5, y: 0.5 })
  assert.deepEqual(q.drain().map((e) => e.e + (e.x ?? '')), ['m0.3', 'd0.3', 'm0.5', 'u0.5'])
  assert.equal(q.size, 0)
  for (let i = 0; i < 1000; i++) q.push({ e: 'k', c: 'KeyA', d: i % 2 })
  assert.ok(q.size <= 16, 'tope: ' + q.size)
  const first = q.drain(); assert.equal(first.length, 4)
  q.clear(); assert.equal(q.size, 0)
})

test('soltar todo: botones y teclas pulsadas, y queda vacío', async () => {
  const L = await load()
  const h = new L.Held()
  h.keyDown('ControlLeft'); h.keyDown('KeyC'); h.btnDown(0, 0.2, 0.3); h.btnDown(2, 0.9, 0.9)
  assert.equal(h.keyUp('KeyC'), true); assert.equal(h.keyUp('KeyC'), false)
  const evs = h.releaseAll()
  assert.deepEqual(evs, [{ e: 'u', b: 0, x: 0.2, y: 0.3 }, { e: 'u', b: 2, x: 0.9, y: 0.9 }, { e: 'k', c: 'ControlLeft', d: 0 }])
  for (const e of evs) assert.ok(P.cleanEvent(e))
  assert.deepEqual(h.releaseAll(), [])
})

test('todos los motivos del protocolo tienen un texto', async () => {
  const L = await load()
  for (const w of [...P.NO_WHY, ...P.END_WHY]) assert.ok(L.whyText(w, 'Ana').length > 10 && !L.whyText(w, 'Ana').includes('El control ha terminado.') || w === 'x', w)
  assert.ok(L.whyText('denied', 'Ana').includes('Ana'))
  assert.equal(L.whyText('???'), 'El control ha terminado.')
})
