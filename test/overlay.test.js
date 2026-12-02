'use strict'
// Superposición de «quién habla»: qué filas salen (overlaylogic.js, pura) y la parte pura del proceso principal (overlaygeom.js).
const test = require('node:test')
const assert = require('node:assert/strict')

const L = () => import('../src/renderer/overlaylogic.js')
const G = require('../src/main/overlaygeom')
const colorOf = (id) => '#5865f2'
const M = (id, name, over = {}) => ({ id, name, online: true, voice: { ch: 'voz' }, ...over })
const members = [M('a', 'Ana'), M('b', 'Beto'), M('c', 'Carla'), M('d', 'Dani', { voice: { ch: 'otra' } }), M('e', 'Eva', { online: false })]
const names = (r) => r.rows.map((x) => x.n + (x.s ? '*' : '')).join(',')

test('modo «solo quien habla»: salen los que hablan, y un momento más después de callar; nadie más', async () => {
  const { overlayRows, OVERLAY } = await L()
  let r = overlayRows({ members, ch: 'voz', speaking: new Set(), mode: 'speaking', now: 1000, held: new Map(), colorOf })
  assert.deepEqual(r.rows, [], 'nadie habla: nada que enseñar')
  r = overlayRows({ members, ch: 'voz', speaking: new Set(['b']), mode: 'speaking', now: 2000, held: r.held, colorOf })
  assert.equal(names(r), 'Beto*')
  r = overlayRows({ members, ch: 'voz', speaking: new Set(['b', 'a']), mode: 'speaking', now: 2200, held: r.held, colorOf })
  assert.equal(names(r), 'Ana*,Beto*', 'los que hablan, por nombre si empezaron a la vez')
  r = overlayRows({ members, ch: 'voz', speaking: new Set(['a']), mode: 'speaking', now: 2400, held: r.held, colorOf })
  assert.equal(names(r), 'Ana*,Beto', 'Beto calla pero sigue un instante (sin parpadeos)')
  r = overlayRows({ members, ch: 'voz', speaking: new Set(['a']), mode: 'speaking', now: 2200 + OVERLAY.holdMs + 1, held: r.held, colorOf })
  assert.equal(names(r), 'Ana*', 'pasado el tiempo, desaparece')
})

test('modo «todos»: cada persona de ESA llamada (en línea), los que hablan primero', async () => {
  const { overlayRows } = await L()
  const r = overlayRows({ members, ch: 'voz', speaking: new Set(['c']), mode: 'all', now: 5000, held: new Map(), colorOf })
  assert.equal(names(r), 'Carla*,Ana,Beto', 'sin Dani (otra llamada) ni Eva (desconectada)')
})

test('sin llamada no hay filas; el tope muestra «+N»; el estado anterior no se muta', async () => {
  const { overlayRows, OVERLAY } = await L()
  assert.deepEqual(overlayRows({ members, ch: null, speaking: new Set(['a']), mode: 'all', now: 1, held: new Map(), colorOf }).rows, [])
  const many = Array.from({ length: 12 }, (_, i) => M('p' + i, 'Persona ' + String(i).padStart(2, '0')))
  const r = overlayRows({ members: many, ch: 'voz', speaking: new Set(), mode: 'all', now: 1, held: new Map(), colorOf })
  assert.equal(r.rows.length, OVERLAY.maxRows); assert.equal(r.more, 12 - OVERLAY.maxRows)
  const held = new Map([['a', 1000]])
  overlayRows({ members, ch: 'voz', speaking: new Set(['b']), mode: 'speaking', now: 2000, held, colorOf })
  assert.deepEqual([...held], [['a', 1000]])
  const old = overlayRows({ members, ch: 'voz', speaking: new Set(), mode: 'speaking', now: 100000, held: new Map([['a', 1000]]), colorOf })
  assert.equal(old.held.size, 0, 'a quien lleva más de un minuto callado se le olvida')
})

test('las filas llevan el color y la foto de cada persona, y un valor raro no rompe nada', async () => {
  const { overlayRows } = await L()
  const r = overlayRows({ members: [M('a', 'Ana', { av: 'f'.repeat(64) }), M('b', undefined), null, undefined], ch: 'voz', speaking: new Set(), mode: 'all', now: 1, held: new Map(), colorOf: (id) => '#' + 'abcdef'.slice(0, 6) })
  assert.deepEqual(r.rows.map((x) => [x.n, x.c, x.a.length]), [['Ana', '#abcdef', 64], ['?', '#abcdef', 0]])
  const { pick } = await L()
  assert.equal(pick('x', ['a', 'b'], 'a'), 'a'); assert.equal(pick('b', ['a', 'b'], 'a'), 'b'); assert.equal(pick(undefined, ['a'], 'a'), 'a')
})

test('supported: Windows y X11 sí; Wayland (el sistema no deja dibujar encima) y otros sistemas, no', () => {
  assert.equal(G.supported({}, 'win32'), true)
  assert.equal(G.supported({ DISPLAY: ':0' }, 'linux'), true)
  assert.equal(G.supported({ XDG_SESSION_TYPE: 'wayland' }, 'linux'), false)
  assert.equal(G.supported({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, 'linux'), false, 'aunque haya XWayland')
  assert.equal(G.supported({}, 'darwin'), false)
})

test('cleanUpdate: solo lo bien formado, con nombres limpios y topes; nunca lanza', () => {
  assert.equal(G.cleanUpdate(null), null); assert.equal(G.cleanUpdate({}), null); assert.equal(G.cleanUpdate({ rows: 'x' }), null); assert.equal(G.cleanUpdate({ rows: [] }), null)
  const u = G.cleanUpdate({ rows: [{ n: ' An\u0000a‮  Gil ', c: '#12ABef', s: 1, a: 'a'.repeat(64) }, { n: 'x'.repeat(80), c: 'red; background:url(x)', s: 5, a: '../../etc' }, null, 7], more: 500 })
  assert.deepEqual(u.rows[0], { n: 'An a Gil', c: '#12ABef', s: 1, a: 'a'.repeat(64) })
  assert.equal(u.rows[1].n.length, 32); assert.equal(u.rows[1].c, '#5865f2'); assert.equal(u.rows[1].s, 0); assert.equal(u.rows[1].a, '')
  assert.equal(u.rows.length, 2); assert.equal(u.more, 99)
  assert.equal(G.cleanUpdate({ rows: Array.from({ length: 30 }, () => ({ n: 'a' })) }).rows.length, G.MAX_ROWS)
  assert.equal(G.cleanUpdate({ get rows() { throw new Error('boom') } }), null)
  assert.equal(G.cleanName(''), '?'); assert.equal(G.cleanName(undefined), '?')
})

test('cleanPrefs: valores válidos o los de por defecto', () => {
  assert.deepEqual(G.cleanPrefs({}), { on: false, corner: 'tr', size: 'm', mode: 'speaking' })
  assert.deepEqual(G.cleanPrefs({ overlay: true, overlayCorner: 'bl', overlaySize: 'l', overlayMode: 'all' }), { on: true, corner: 'bl', size: 'l', mode: 'all' })
  assert.deepEqual(G.cleanPrefs({ overlay: 'sí', overlayCorner: 'centro', overlaySize: 'xxl', overlayMode: 5 }), { on: false, corner: 'tr', size: 'm', mode: 'speaking' })
  assert.deepEqual(G.cleanPrefs({ overlaySize: '__proto__' }).size, 'm')
})

test('bounds: cada esquina queda a su margen, dentro del área útil (también con la barra de tareas y varios monitores)', () => {
  for (const wa of [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 40, width: 2560, height: 1400 }, { x: -1280, y: 0, width: 1280, height: 984 }]) {
    for (const size of ['s', 'm', 'l']) for (const count of [1, 3, 8]) for (const more of [false, true]) {
      const sz = G.SIZES[size]
      const rows = count + (more ? 1 : 0)
      const h = 2 * G.PAD + rows * sz.row + (rows - 1) * G.GAP
      const b = { tl: G.bounds(wa, 'tl', size, count, more), tr: G.bounds(wa, 'tr', size, count, more), bl: G.bounds(wa, 'bl', size, count, more), br: G.bounds(wa, 'br', size, count, more) }
      assert.deepEqual(b.tl, { x: wa.x + G.MARGIN, y: wa.y + G.MARGIN, width: sz.w, height: h })
      assert.equal(b.tr.x, wa.x + wa.width - sz.w - G.MARGIN); assert.equal(b.tr.y, wa.y + G.MARGIN)
      assert.equal(b.bl.x, wa.x + G.MARGIN); assert.equal(b.bl.y, wa.y + wa.height - h - G.MARGIN)
      assert.equal(b.br.x, wa.x + wa.width - sz.w - G.MARGIN); assert.equal(b.br.y, wa.y + wa.height - h - G.MARGIN)
      for (const r of Object.values(b)) assert.ok(r.x >= wa.x && r.y >= wa.y && r.x + r.width <= wa.x + wa.width && r.y + r.height <= wa.y + wa.height, JSON.stringify([wa, r]))
    }
  }
  assert.deepEqual(G.bounds({ x: 0, y: 0, width: 100, height: 60 }, 'br', 'l', 8), { x: 0, y: 0, width: 100, height: 60 }, 'una pantalla diminuta no deja la ventana fuera')
  assert.equal(G.bounds({ x: 0, y: 0, width: 1920, height: 1080 }, 'tl', 'zz', 0).width, G.SIZES.m.w, 'un tamaño raro usa el mediano')
})
