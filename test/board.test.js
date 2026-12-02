'use strict'
// Pizarra compartida (boardlogic.js): validación estricta y convergencia en cualquier orden de llegada.
const test = require('node:test')
const assert = require('node:assert/strict')

const B = () => import('../src/renderer/boardlogic.js')
const ME = 'a'.repeat(64); const BETO = 'b'.repeat(64); const CARLA = 'c'.repeat(64)
const stroke = (n, c = 0, w = 1, p = [[10, 10], [20, 30]]) => ({ t: 'wb', o: 's', n, c, w, p })
const keys = (board) => board.visible().map((s) => s.a[0] + s.n).join(',')
let T = 1_000_000
const tick = () => (T += 10)

test('cleanOp: un trazo válido se copia limpio; todo lo que no encaja EXACTAMENTE se descarta', async () => {
  const { cleanOp, BOARD } = await B()
  const ok = cleanOp(stroke(5, 3, 2, [[0, 0], [1600, 900], [5, 6]]))
  assert.deepEqual(ok, stroke(5, 3, 2, [[0, 0], [1600, 900], [5, 6]]))
  const bad = [
    null, 'x', [], {}, { t: 'wb' }, { t: 'otro', o: 's' }, { ...stroke(1), o: 'zz' }, { ...stroke(1), extra: 1 },
    stroke(0), stroke(-1), stroke(1.5), stroke(2 ** 31 + 1), stroke('1'), stroke(1, 8), stroke(1, -1), stroke(1, 0.5), stroke(1, 0, 3), stroke(1, 0, -1),
    stroke(1, 0, 0, []), stroke(1, 0, 0, 'ab'), stroke(1, 0, 0, [[1, 2, 3]]), stroke(1, 0, 0, [[1]]), stroke(1, 0, 0, [[-1, 0]]), stroke(1, 0, 0, [[1601, 0]]),
    stroke(1, 0, 0, [[0, 901]]), stroke(1, 0, 0, [[0.5, 1]]), stroke(1, 0, 0, [['1', 1]]), stroke(1, 0, 0, [[NaN, 1]]), stroke(1, 0, 0, [[Infinity, 1]]),
    stroke(1, 0, 0, Array.from({ length: BOARD.maxPoints + 1 }, () => [1, 1]))
  ]
  for (const b of bad) assert.equal(cleanOp(b), null, JSON.stringify(b)?.slice(0, 80))
  assert.ok(cleanOp(stroke(1, 0, 0, Array.from({ length: BOARD.maxPoints }, () => [1, 1]))), 'en el tope entra')
  // lo que se devuelve es una copia: tocar el original no cambia nada
  const src = stroke(1); const c = cleanOp(src); src.p[0][0] = 999
  assert.equal(c.p[0][0], 10)
})

test('cleanOp: deshacer, borrar todo y lotes', async () => {
  const { cleanOp } = await B()
  assert.deepEqual(cleanOp({ t: 'wb', o: 'u', n: 4 }), { t: 'wb', o: 'u', n: 4 })
  for (const b of [{ t: 'wb', o: 'u' }, { t: 'wb', o: 'u', n: 0 }, { t: 'wb', o: 'u', n: 4, a: ME }, { t: 'wb', o: 'u', n: 'x' }]) assert.equal(cleanOp(b), null)
  assert.deepEqual(cleanOp({ t: 'wb', o: 'c', k: { [BETO]: 7 } }), { t: 'wb', o: 'c', k: { [BETO]: 7 } })
  assert.deepEqual(cleanOp({ t: 'wb', o: 'c', k: {} }), { t: 'wb', o: 'c', k: {} }, 'borrar una pizarra vacía es válido')
  for (const k of [null, [], { zz: 1 }, { [BETO]: 0 }, { [BETO]: 1.5 }, { [BETO]: 'a' }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i.toString(16).padStart(64, '0'), 1]))]) assert.equal(cleanOp({ t: 'wb', o: 'c', k }), null)
  const batch = { t: 'wb', o: 'b', i: [{ a: BETO, n: 2, c: 1, w: 1, p: [[1, 1]] }], cl: { [CARLA]: 3 }, un: [[BETO, 1]] }
  assert.deepEqual(cleanOp(batch), batch)
  for (const b of [{ ...batch, i: [{ n: 2, c: 1, w: 1, p: [[1, 1]] }] }, { ...batch, i: [{ ...batch.i[0], a: 'zz' }] }, { ...batch, un: [['zz', 1]] }, { ...batch, un: [[BETO, 0]] }, { ...batch, un: Array.from({ length: 201 }, () => [BETO, 1]) }, { ...batch, i: Array.from({ length: 26 }, () => batch.i[0]) }, { ...batch, cl: { zz: 1 } }, { ...batch, extra: 1 }]) assert.equal(cleanOp(b), null)
})

test('cleanOp: un mensaje demasiado grande o raro no lanza nunca', async () => {
  const { cleanOp } = await B()
  const circ = { t: 'wb', o: 's' }; circ.self = circ
  assert.equal(cleanOp(circ), null)
  const big = { t: 'wb', o: 'b', i: Array.from({ length: 25 }, (_, n) => ({ a: ME, n: n + 1, c: 0, w: 0, p: Array.from({ length: 300 }, () => [1600, 900]) })), cl: {}, un: [] }
  assert.equal(cleanOp(big), null, 'más grande que el tope de un mensaje')
  assert.equal(cleanOp({ t: 'wb', o: 's', n: 1, c: 0, w: 0, p: { length: 3, 0: [1, 1] } }), null)
})

test('dibujar, deshacer lo propio y borrar todo', async () => {
  const { Board, cleanOp } = await B()
  const b = new Board()
  assert.equal(b.isEmpty, true)
  assert.equal(b.apply(ME, cleanOp(stroke(1)), tick()), true)
  assert.equal(b.apply(ME, cleanOp(stroke(1)), tick()), false, 'el mismo trazo dos veces no cambia nada')
  assert.equal(b.apply(BETO, cleanOp(stroke(1)), tick()), true, 'el mismo número de otra persona es otro trazo')
  assert.equal(keys(b), 'a1,b1')
  assert.deepEqual(b.lastMine(ME).n, 1)
  // deshacer: solo lo propio; Beto no puede quitar el trazo de Ana
  assert.equal(b.apply(BETO, { t: 'wb', o: 'u', n: 1 }, tick()), true)
  assert.equal(keys(b), 'a1')
  assert.equal(b.apply(CARLA, { t: 'wb', o: 'u', n: 1 }, tick()), false, 'Carla no tiene ese trazo')
  assert.equal(keys(b), 'a1')
  assert.equal(b.apply(ME, { t: 'wb', o: 'u', n: 1 }, tick()), true)
  assert.equal(b.isEmpty, true)
  assert.equal(b.apply(ME, cleanOp(stroke(1)), tick()), false, 'un trazo deshecho no vuelve aunque llegue otra vez')
  // borrar todo: borra lo visto, no lo que se dibujaba a la vez
  b.apply(ME, cleanOp(stroke(2)), tick()); b.apply(BETO, cleanOp(stroke(3)), tick())
  const clr = b.clearOp()
  assert.deepEqual(clr.k, { [ME]: 2, [BETO]: 3 })
  assert.equal(b.apply(CARLA, cleanOp(clr), tick()), true)
  assert.equal(b.isEmpty, true)
  assert.equal(b.apply(BETO, cleanOp(stroke(4)), tick()), true, 'un trazo posterior se ve')
  assert.equal(b.apply(BETO, cleanOp(stroke(3)), tick()), false, 'uno anterior al borrado, no')
  assert.equal(keys(b), 'b4')
})

test('CONVERGENCIA: las mismas operaciones en cualquier orden dan el mismo resultado, incluso con borrados y deshacer cruzados', async () => {
  const { Board, cleanOp } = await B()
  const ops = [
    [ME, stroke(1)], [ME, stroke(2)], [BETO, stroke(1)], [BETO, stroke(2, 3)], [CARLA, stroke(5)],
    [ME, { t: 'wb', o: 'u', n: 2 }], [BETO, { t: 'wb', o: 'c', k: { [ME]: 2, [BETO]: 1 } }],
    [CARLA, { t: 'wb', o: 'c', k: { [CARLA]: 5, [ME]: 1 } }], [ME, stroke(7)], [BETO, { t: 'wb', o: 'u', n: 2 }]
  ].map(([from, op]) => [from, cleanOp(op)])
  assert.ok(ops.every((o) => o[1]))
  const run = (order) => { const b = new Board(); let t = 0; for (const i of order) b.apply(ops[i][0], ops[i][1], (t += 1000)); return b }
  const ref = run(ops.map((_, i) => i))
  const refKeys = keys(ref)
  // 300 órdenes distintas (barajado con semilla fija)
  let seed = 12345
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  for (let r = 0; r < 300; r++) {
    const order = ops.map((_, i) => i)
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]] }
    const b = run(order)
    assert.equal(keys(b), refKeys, 'orden ' + order.join(','))
  }
  assert.equal(refKeys, 'a7', 'y el resultado es el esperable: los borrados se llevan lo que veían (también el trazo 5 de Carla, que ella misma borra) y el 7 de Ana, posterior a todo, se queda')
})

test('quien llega tarde recibe un resumen y acaba con lo mismo (trazos, borrados y deshechos)', async () => {
  const { Board, cleanOp } = await B()
  const a = new Board()
  let t = 0
  const put = (from, op) => a.apply(from, cleanOp(op), (t += 500))
  for (let i = 1; i <= 60; i++) put(i % 2 ? ME : BETO, stroke(i, i % 8, i % 3))
  put(ME, { t: 'wb', o: 'u', n: 3 })
  put(BETO, { t: 'wb', o: 'c', k: { [ME]: 20, [BETO]: 20 } })
  for (let i = 61; i <= 70; i++) put(CARLA, stroke(i))
  const snap = a.snapshot()
  assert.ok(snap.length >= 3)
  for (const m of snap) { assert.ok(cleanOp(m), 'cada lote es válido'); assert.ok(JSON.stringify(m).length < 40000) }
  const late = new Board()
  for (const m of snap) late.apply(ME, cleanOp(m), (t += 500))
  assert.equal(keys(late), keys(a))
  assert.ok(late.count > 0 && late.count < 60)
  assert.deepEqual(new Board().snapshot(), [], 'una pizarra vacía no manda nada')
})

test('tope de trazos visibles: pasado el tope no entra ninguno más (hasta que se borra o se deshace)', async () => {
  const { Board, BOARD } = await B()
  const b = new Board()
  let t = 0
  for (let i = 1; i <= BOARD.maxStrokes + 20; i++) b.apply(i % 2 ? ME : BETO, stroke(i), (t += 100000)) // sin tocar el ritmo
  assert.equal(b.count, BOARD.maxStrokes)
  assert.equal(b.apply(ME, stroke(99999), (t += 100000)), false)
  assert.equal(b.apply(ME, { t: 'wb', o: 'u', n: 1 }, (t += 100000)), true)
  assert.equal(b.apply(ME, stroke(99999), (t += 100000)), true, 'al quitar uno, cabe otro')
})

test('ritmo por persona: una inundación se frena, otra persona no se ve afectada y pasado el tiempo vuelve a poder', async () => {
  const { Board, BOARD } = await B()
  const b = new Board()
  let accepted = 0
  for (let i = 1; i <= BOARD.rateOps * 2; i++) if (b.apply(ME, stroke(i), 1000 + i)) accepted++
  assert.equal(accepted, BOARD.rateOps)
  assert.equal(b.apply(BETO, stroke(1), 1500), true, 'otra persona no cuenta en el ritmo de Ana')
  assert.equal(b.apply(ME, stroke(5000), 1000 + BOARD.rateMs + 500), true, 'pasado el tiempo, vuelve a poder')
  assert.equal(b.apply('zz', stroke(1), 9e6), false, 'un autor que no es una clave de conexión no vale')
  assert.equal(b.apply(ME, null, 9e6), false)
})

test('strokeOp: números que solo crecen (también tras salir y volver) y trazos largos simplificados', async () => {
  const { Board, BOARD, simplify } = await B()
  const b = new Board()
  const n1 = b.strokeOp(1, 1, [[1, 1]], 5_000_000).n
  const n2 = b.strokeOp(1, 1, [[1, 1]], 5_000_000).n
  assert.ok(n2 === n1 + 1)
  b.reset()
  assert.ok(b.strokeOp(1, 1, [[1, 1]], 5_000_000 + 60_000).n > n2, 'al volver a la llamada no choca con lo viejo')
  const long = Array.from({ length: 1000 }, (_, i) => [i % 1600, i % 900])
  const s = simplify(long)
  assert.equal(s.length, BOARD.maxPoints); assert.deepEqual(s[0], long[0]); assert.deepEqual(s.at(-1), long.at(-1))
  assert.deepEqual(simplify([[1, 1], [2, 2]]), [[1, 1], [2, 2]])
  assert.equal(b.strokeOp(0, 0, long).p.length, BOARD.maxPoints)
})

test('el estado anterior de otras operaciones no se contamina: apply no guarda referencias al mensaje', async () => {
  const { Board, cleanOp } = await B()
  const b = new Board()
  const op = cleanOp(stroke(1))
  b.apply(ME, op, tick())
  op.p[0][0] = 777
  assert.equal(b.visible()[0].p[0][0], 10, 'el trazo guardado es una copia propia')
})

test('borrar todo solo avanza (un borrado antiguo que llega tarde no «des-borra») y el lote aplica lo deshecho antes y después', async () => {
  const { Board, cleanOp } = await B()
  const b = new Board()
  let t = 0
  b.apply(CARLA, cleanOp({ t: 'wb', o: 'c', k: { [BETO]: 5 } }), (t += 500))
  b.apply(CARLA, cleanOp({ t: 'wb', o: 'c', k: { [BETO]: 2 } }), (t += 500)) // un borrado anterior llega tarde
  assert.equal(b.apply(BETO, cleanOp(stroke(3)), (t += 500)), false, 'lo anterior al borrado grande sigue borrado')
  assert.equal(b.apply(BETO, cleanOp(stroke(6)), (t += 500)), true)
  // lote con «deshechos»: quita lo que ya estaba y evita lo que llegue después
  b.apply(ME, cleanOp(stroke(1)), (t += 500))
  const batch = (un) => cleanOp({ t: 'wb', o: 'b', i: [], cl: {}, un })
  assert.equal(b.apply(CARLA, batch([[ME, 1], [ME, 9]]), (t += 500)), true)
  assert.equal(keys(b), 'b6')
  assert.equal(b.apply(ME, cleanOp(stroke(9)), (t += 500)), false, 'uno deshecho antes de llegar no aparece')
})

test('toBoard: el ratón se mide dentro de la parte pintada, también cuando la caja no es 16:9 (barras a los lados o arriba y abajo)', async () => {
  const { toBoard, BOARD } = await B()
  const r16 = { left: 100, top: 50, width: 800, height: 450 }
  assert.deepEqual(toBoard(r16, 100, 50), [0, 0]); assert.deepEqual(toBoard(r16, 900, 500), [BOARD.w, BOARD.h]); assert.deepEqual(toBoard(r16, 500, 275), [800, 450])
  // caja más ancha: la pizarra mide 800x450 centrada, con 100 px de barra a cada lado
  const ancha = { left: 0, top: 0, width: 1000, height: 450 }
  assert.deepEqual(toBoard(ancha, 100, 0), [0, 0]); assert.deepEqual(toBoard(ancha, 900, 450), [BOARD.w, BOARD.h]); assert.deepEqual(toBoard(ancha, 500, 225), [800, 450])
  assert.deepEqual(toBoard(ancha, 20, 225), [0, 450], 'en la barra se agarra al borde')
  // caja más alta: barras arriba y abajo
  const alta = { left: 0, top: 0, width: 800, height: 650 }
  assert.deepEqual(toBoard(alta, 0, 100), [0, 0]); assert.deepEqual(toBoard(alta, 800, 550), [BOARD.w, BOARD.h]); assert.deepEqual(toBoard(alta, 400, 325), [800, 450])
  assert.deepEqual(toBoard({ left: 0, top: 0, width: 0, height: 0 }, 5, 5), [0, 0], 'una caja vacía no rompe nada')
})
