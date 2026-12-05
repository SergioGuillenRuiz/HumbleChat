'use strict'
// Alojamiento rotativo: el modelo del turno (src/core/hostlease.js), con un «mundo» simulado: relojes virtuales, mensajes con retraso y
// conexiones que se cortan. Nada de red real: lo que se comprueba es que, sea cual sea el orden en que se caen y vuelven, nunca acaban
// dos titulares a la vez y siempre acaba habiendo uno.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const L = require('../src/core/hostlease')

const SID = 'a1b2c3d4e5f60718'
const id = (n) => crypto.createHash('sha256').update('nodo' + n).digest('hex')
const ver = (gen, seq, wv = '') => ({ gen, seq, wv })
const FAST = { leaseMs: 3000, turnMs: 500, claimMs: 400, beatMs: 500, graceMs: 1 }

test('versiones: gen, luego seq, luego hash; la nada es la más antigua', () => {
  assert.ok(L.cmpVer(ver(2, 0), ver(1, 99)) > 0)
  assert.ok(L.cmpVer(ver(1, 5), ver(1, 4)) > 0)
  assert.equal(L.cmpVer(ver(1, 5, 'a'.repeat(64)), ver(1, 5, 'a'.repeat(64))), 0)
  assert.ok(L.cmpVer(ver(1, 1, 'b'.repeat(64)), ver(1, 1, 'a'.repeat(64))) > 0)
  assert.ok(L.cmpVer(ver(1, 0), L.NO_VER) > 0)
})

test('cleanVer: solo números enteros y un hash de 64 hex (o vacío)', () => {
  assert.deepEqual(L.cleanVer({ gen: 1, seq: 2, wv: '' }), { gen: 1, seq: 2, wv: '' })
  for (const bad of [null, 5, 'x', {}, { gen: -1, seq: 0, wv: '' }, { gen: 1.5, seq: 0, wv: '' }, { gen: 1, seq: 2 ** 41, wv: '' }, { gen: 1, seq: 0, wv: 'zz' }, { gen: '1', seq: 0, wv: '' }, { gen: 1, seq: 0, wv: 'a'.repeat(63) }]) assert.equal(L.cleanVer(bad), null, JSON.stringify(bad))
})

test('el turno es determinista, distinto en cada generación y no depende del orden de entrada', () => {
  const ids = [1, 2, 3, 4, 5].map(id)
  const order = (gen, list) => [...list].sort((a, b) => (L.rankOf(SID, gen, a) < L.rankOf(SID, gen, b) ? -1 : 1))
  assert.deepEqual(order(7, ids), order(7, [...ids].reverse()))
  const firsts = new Set()
  for (let g = 1; g <= 40; g++) firsts.add(order(g, ids)[0])
  assert.ok(firsts.size >= 3, 'el primer turno rota entre varios (no carga siempre con la misma persona)')
})

test('claimBeats: la mayor generación gana; a igual generación, el menor turno; es un orden total', () => {
  const a = { gen: 3, id: id(1) }; const b = { gen: 2, id: id(2) }
  assert.equal(L.claimBeats(SID, a, b), true)
  assert.equal(L.claimBeats(SID, b, a), false)
  const c = { gen: 3, id: id(2) }
  assert.notEqual(L.claimBeats(SID, a, c), L.claimBeats(SID, c, a), 'exactamente uno de los dos gana')
})

// ───────────── un mundo simulado ─────────────

/** N equipos con su Lease, una red con retraso y cortes, y un reloj virtual. */
function world(n, { ms = 0, cands = null, vers = null } = {}) {
  const ids = Array.from({ length: n }, (_, i) => id(i))
  const net = { now: 1_000_000, cut: new Set(), queue: [], latency: 80, log: [] }
  const nodes = ids.map((me, i) => ({
    me, i, up: true, hosting: false, lease: new L.Lease(SID, me, net.now, FAST), canHost: true, force: false,
    ver: vers?.[i] || ver(1, 1), cand: cands ? cands.includes(i) : true
  }))
  const by = new Map(nodes.map((x) => [x.me, x]))
  const linked = (a, b) => a !== b && by.get(a).up && by.get(b).up && !net.cut.has([a, b].sort().join('|'))
  const send = (from, to, m) => { if (linked(from, to)) net.queue.push({ at: net.now + net.latency, from, to, m }) }
  const bcast = (from, m) => { for (const x of nodes) if (x.me !== from) send(from, x.me, m) }
  const beatMsg = (x) => ({ k: 'beat', gen: x.lease.gen, ver: x.ver })
  const deliver = (e) => {
    const x = by.get(e.to)
    if (!x.up || !linked(e.from, e.to)) return
    const m = e.m
    if (m.k === 'beat') {
      const r = x.lease.hearBeat(e.from, m, net.now)
      if (r.yield) { x.hosting = false; net.log.push(`${x.i} cede ante ${by.get(e.from).i}`) }
      if (r.rebuke) send(x.me, e.from, beatMsg(x))
    } else if (m.k === 'rel') x.lease.hearRelease(e.from, m, net.now)
    else if (m.k === 'req') x.lease.hearRequest()
  }
  function step(ms) {
    const end = net.now + ms
    while (net.now < end) {
      net.now += 50
      net.queue.sort((a, b) => a.at - b.at)
      while (net.queue.length && net.queue[0].at <= net.now) deliver(net.queue.shift())
      for (const x of nodes) {
        if (!x.up || !x.cand) continue
        const c = {
          direct: (o) => linked(x.me, o), online: (o) => linked(x.me, o),
          cands: nodes.filter((y) => y !== x && y.cand && linked(x.me, y.me)).map((y) => ({ id: y.me, ver: y.ver })),
          myVer: x.ver, canHost: x.canHost, force: x.force
        }
        const a = x.lease.tick(net.now, c)
        if (a.do === 'claim') bcast(x.me, beatMsg(x))
        else if (a.do === 'host') { x.hosting = true; net.log.push(`${x.i} aloja (gen ${a.gen})`); bcast(x.me, beatMsg(x)) }
        else if (a.do === 'beat') bcast(x.me, beatMsg(x))
      }
    }
  }
  const holders = () => nodes.filter((x) => x.up && x.hosting)
  const crash = (i) => { nodes[i].up = false; nodes[i].hosting = false }
  const revive = (i) => { const x = nodes[i]; x.up = true; x.lease = new L.Lease(SID, x.me, net.now, FAST) }
  const release = (i, pass) => { const x = nodes[i]; const gen = x.lease.release(net.now, { pass }); x.hosting = false; bcast(x.me, { k: 'rel', gen, pass }) }
  const cut = (a, b) => net.cut.add([nodes[a].me, nodes[b].me].sort().join('|'))
  const heal = () => net.cut.clear()
  return { nodes, net, step, holders, crash, revive, release, cut, heal, bcast, send, ids, by }
}

test('con nadie alojando, alguien lo enciende y los demás se quedan quietos', () => {
  const w = world(4)
  w.step(8000)
  assert.equal(w.holders().length, 1, w.net.log.join(' | '))
  const h = w.holders()[0]
  w.step(20_000)
  assert.deepEqual(w.holders().map((x) => x.i), [h.i], 'sigue siendo el mismo, sin vaivenes')
  for (const x of w.nodes) if (x !== h) assert.equal(x.lease.holder, h.me, 'todos saben quién es')
})

test('si el titular se cae, el turno pasa a otro dentro del plazo y solo a uno', () => {
  const w = world(5)
  w.step(8000)
  const first = w.holders()[0]
  w.crash(first.i)
  w.step(FAST.leaseMs - 500)
  assert.equal(w.holders().length, 0, 'antes del plazo nadie lo toma')
  w.step(6000)
  assert.equal(w.holders().length, 1, w.net.log.join(' | '))
  assert.notEqual(w.holders()[0].i, first.i)
  assert.ok(w.holders()[0].lease.gen > first.lease.gen || w.holders()[0].lease.gen >= 2)
})

test('pasar el turno al irse: el siguiente lo enciende sin esperar al plazo de caída', () => {
  const w = world(3)
  w.step(8000)
  const first = w.holders()[0]
  const t0 = w.net.now
  w.release(first.i, true)
  while (!w.holders().length && w.net.now - t0 < 10_000) w.step(50)
  assert.equal(w.holders().length, 1)
  assert.ok(w.net.now - t0 < FAST.leaseMs, `mucho antes de lo que tardaría en darse por caído (tardó ${w.net.now - t0} ms)`)
  assert.notEqual(w.holders()[0].i, first.i)
})

test('apagado a propósito para todos: nadie lo enciende solo; alguien lo pide y entonces sí', () => {
  const w = world(3)
  w.step(8000)
  const first = w.holders()[0]
  w.release(first.i, false)
  w.step(20_000)
  assert.equal(w.holders().length, 0, 'se respeta el apagado')
  // el primero también se quedó quieto: lo apagó él
  const asker = w.nodes.find((x) => x !== first)
  for (const x of w.nodes) if (x.me !== asker.me) w.send(asker.me, x.me, { k: 'req' })
  asker.lease.hearRequest()
  w.step(8000)
  assert.equal(w.holders().length, 1, w.net.log.join(' | '))
})

test('quien solo tiene una copia vieja no lo enciende (perdería progreso) salvo que la persona lo confirme', () => {
  const w = world(3, { vers: [ver(1, 9), ver(1, 3), ver(1, 3)] })
  w.step(4000)
  assert.deepEqual(w.holders().map((x) => x.i), [0], 'solo el que tiene la copia buena la aloja: ' + w.net.log.join(' | '))
  w.crash(0) // la copia buena está en el que se ha ido
  w.step(12_000)
  assert.equal(w.holders().length, 0, 'ni el 1 ni el 2 lo encienden con la copia de hace 6 versiones')
  assert.equal(w.nodes[1].lease.tick(w.net.now, { direct: () => false, online: () => false, cands: [{ id: w.nodes[0].me, ver: ver(1, 9) }], myVer: w.nodes[1].ver, canHost: true }).why, 'stale')
  w.nodes[1].force = true
  w.step(6000)
  assert.deepEqual(w.holders().map((x) => x.i), [1], w.net.log.join(' | '))
})

test('entre dos con la misma copia gana el turno de menor hash, no el que antes llegó', () => {
  const w = world(2)
  const next = 1
  const first = [0, 1].sort((a, b) => (L.rankOf(SID, next, w.ids[a]) < L.rankOf(SID, next, w.ids[b]) ? -1 : 1))[0]
  w.step(8000)
  assert.deepEqual(w.holders().map((x) => x.i), [first])
})

test('quien no puede alojarlo (sin carpeta, ocupado) no entra en el reparto', () => {
  const w = world(3)
  w.nodes[0].canHost = false; w.nodes[1].canHost = false
  w.step(10_000)
  assert.deepEqual(w.holders().map((x) => x.i), [2])
})

test('reclamaciones simultáneas con la misma generación: uno solo se queda, el otro cede', () => {
  const w = world(2)
  // los dos reclaman a la vez, sin haberse oído
  w.cut(0, 1)
  w.step(2000)
  assert.equal(w.holders().length, 2, 'con la red partida, cada mitad elige el suyo (el límite que se documenta)')
  w.heal()
  w.step(3000)
  assert.equal(w.holders().length, 1, 'al volver a verse, solo uno: ' + w.net.log.join(' | '))
  const keep = w.holders()[0]
  for (const x of w.nodes) assert.equal(x.lease.holder, keep.me)
})

test('red partida y vuelta: gana la mayor generación y el perdedor cede, sin vaivenes después', () => {
  const w = world(5)
  w.step(6000)
  const first = w.holders()[0]
  // se parte: el titular con uno de ellos de un lado, los otros tres del otro
  const side = new Set([first.i, (first.i + 1) % 5])
  for (const a of w.nodes) for (const b of w.nodes) if (a.i < b.i && side.has(a.i) !== side.has(b.i)) w.cut(a.i, b.i)
  w.step(15_000)
  assert.equal(w.holders().length, 2, 'cada mitad con su titular: ' + w.net.log.join(' | '))
  w.heal()
  w.step(8000)
  assert.equal(w.holders().length, 1, w.net.log.join(' | '))
  const keep = w.holders()[0]
  const gens = w.nodes.map((x) => x.lease.gen)
  assert.equal(keep.lease.gen, Math.max(...gens), 'se queda el de mayor generación')
  w.step(20_000)
  assert.deepEqual(w.holders().map((x) => x.i), [keep.i], 'estable')
})

test('un titular viejo que vuelve tras mucho tiempo cede y no pisa al actual', () => {
  const w = world(3)
  w.step(8000)
  const old = w.holders()[0]
  w.cut(old.i, (old.i + 1) % 3); w.cut(old.i, (old.i + 2) % 3) // queda aislado, pero sigue «alojando» para sí
  w.step(15_000)
  const now = w.holders().filter((x) => x !== old)
  assert.equal(now.length, 1)
  assert.equal(old.hosting, true, 'aislado no se entera de nada')
  w.heal()
  w.step(6000)
  assert.equal(old.hosting, false, 'al volver, cede: ' + w.net.log.join(' | '))
  assert.deepEqual(w.holders().map((x) => x.i), [now[0].i])
})

test('un mensaje de «titular» con un id raro, una generación inválida o de uno mismo no cambia nada', () => {
  const l = new L.Lease(SID, id(0), 0, FAST)
  for (const [from, d] of [['no-hex', { gen: 3 }], [id(0), { gen: 3 }], [id(1), null], [id(1), { gen: -1 }], [id(1), { gen: 1.5 }], [id(1), { gen: 0 }], [id(1), { gen: 2 ** 41 }], [id(1), { gen: '3' }]]) {
    assert.deepEqual(l.hearBeat(from, d, 10), {}, JSON.stringify([from, d]))
    assert.equal(l.holder, null)
    assert.equal(l.gen, 0)
  }
  assert.equal(l.hearRelease(id(1), { gen: 1 }, 10), false, 'soltar lo que no tenía nadie')
})

test('«soltar» solo vale si lo suelta el titular y de SU generación', () => {
  const l = new L.Lease(SID, id(0), 0, FAST)
  l.hearBeat(id(1), { gen: 4 }, 10)
  assert.equal(l.hearRelease(id(2), { gen: 4, pass: true }, 20), false, 'otro no puede soltarlo por él')
  assert.equal(l.hearRelease(id(1), { gen: 3, pass: true }, 20), false, 'de otra generación')
  assert.equal(l.holder, id(1))
  assert.equal(l.hearRelease(id(1), { gen: 4, pass: false }, 20), true)
  assert.equal(l.holder, null)
  assert.equal(l.stopped, true)
})

test('fuzz: con cortes, caídas y vueltas al azar, al final de cada calma hay un solo titular y estable', () => {
  let seed = 12345
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  for (let round = 0; round < 12; round++) {
    const n = 3 + Math.floor(rnd() * 4)
    const w = world(n)
    for (let ev = 0; ev < 8; ev++) {
      w.step(500 + rnd() * 6000)
      const i = Math.floor(rnd() * n); const j = Math.floor(rnd() * n)
      const r = rnd()
      if (r < 0.25) w.crash(i)
      else if (r < 0.4) { if (!w.nodes[i].up) w.revive(i) }
      else if (r < 0.65 && i !== j) w.cut(i, j)
      else if (r < 0.8) w.heal()
      else if (w.nodes[i].hosting) w.release(i, rnd() < 0.7)
    }
    w.heal()
    for (const x of w.nodes) if (!x.up) w.revive(x.i)
    // los apagados «para todos» esperan a que alguien lo pida: se pide
    w.step(1000)
    for (const x of w.nodes) x.lease.hearRequest()
    w.step(30_000)
    assert.equal(w.holders().length, 1, `ronda ${round} (n=${n}): ` + w.net.log.slice(-10).join(' | '))
    const keep = w.holders()[0]
    w.step(20_000)
    assert.deepEqual(w.holders().map((x) => x.i), [keep.i], `ronda ${round}: sin vaivenes`)
  }
})
