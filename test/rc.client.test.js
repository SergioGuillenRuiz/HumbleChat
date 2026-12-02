'use strict'
// Control remoto — el CONTROLADOR, y el anfitrión y el controlador juntos por un «cable» en memoria.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../src/core/rcproto')
const { RcClient } = require('../src/main/rcclient')
const { RcHost } = require('../src/main/remotecontrol')

const H = 'a'.repeat(64) // el anfitrión, visto desde el controlador
const K = 'b'.repeat(64) // el controlador, visto desde el anfitrión
const flush = () => new Promise((r) => setImmediate(r))

function clientRig() {
  const r = { t: 5000, sent: [], states: [], up: true }
  r.ctx = { id: 'sala1', send: (m) => { r.sent.push(m); return r.up }, connected: () => r.up }
  r.c = new RcClient({ now: () => r.t, emit: (s) => r.states.push(s) })
  r.last = (k) => [...r.sent].reverse().find((m) => m.k === k)
  return r
}

test('pedir, recibir «ok» y mandar entrada con el sid recibido y números de secuencia crecientes', () => {
  const r = clientRig()
  assert.equal(r.c.input([{ e: 'm', x: 0.5, y: 0.5 }]), 0, 'sin permiso no se manda nada')
  assert.equal(r.c.request(H, r.ctx), true)
  const req = r.last('req')
  assert.match(req.rid, /^[0-9a-f]{16}$/)
  assert.equal(r.c.state, 'asking')
  assert.equal(r.c.input([{ e: 'm', x: 0.5, y: 0.5 }]), 0, 'preguntando tampoco')
  const sid = 'c'.repeat(32)
  r.c.onMessage(H, { k: 'ok', rid: req.rid, sid }, r.ctx)
  assert.equal(r.c.state, 'active')
  assert.equal(r.c.input([{ e: 'm', x: 0.5, y: 0.5 }, { e: 'k', c: 'KeyA', d: 1 }]), 2)
  assert.equal(r.c.input([{ e: 'k', c: 'KeyA', d: 0 }]), 1)
  const ins = r.sent.filter((m) => m.k === 'in')
  assert.deepEqual(ins.map((m) => [m.sid, m.seq]), [[sid, 0], [sid, 1]])
  assert.ok(ins.every((m) => P.cleanMsg(m)), 'lo que sale es válido para el anfitrión')
})

test('solo se hace caso al anfitrión al que se pidió, con el rid de la petición', () => {
  const r = clientRig()
  r.c.request(H, r.ctx)
  const rid = r.last('req').rid
  r.c.onMessage('c'.repeat(64), { k: 'ok', rid, sid: 'd'.repeat(32) }, r.ctx) // otra persona
  r.c.onMessage(H, { k: 'ok', rid, sid: 'd'.repeat(32) }, { ...r.ctx, id: 'sala2' }) // otra sala
  r.c.onMessage(H, { k: 'ok', rid: 'e'.repeat(16), sid: 'd'.repeat(32) }, r.ctx) // otra petición
  r.c.onMessage(H, { k: 'ok', rid, sid: 'zz' }, r.ctx) // inválido
  assert.equal(r.c.state, 'asking')
  r.c.onMessage(H, { k: 'ok', rid, sid: 'd'.repeat(32) }, r.ctx)
  assert.equal(r.c.state, 'active')
})

test('«no» del anfitrión termina la petición con su motivo', () => {
  for (const why of ['denied', 'busy', 'unsupported', 'notsharing', 'rate', 'blocked']) {
    const r = clientRig()
    r.c.request(H, r.ctx)
    r.c.onMessage(H, { k: 'no', rid: r.last('req').rid, why }, r.ctx)
    assert.equal(r.c.state, 'idle')
    assert.equal(r.states.at(-1).why, why)
  }
})

test('sin respuesta en el plazo, la petición caduca', () => {
  const r = clientRig()
  r.c.request(H, r.ctx)
  r.t += 74_000; r.c.tick(); assert.equal(r.c.state, 'asking', 'espera lo que pueden tardar los dos diálogos del anfitrión (el suyo y, en Wayland, el del sistema)')
  r.t += 2_000; r.c.tick(); assert.equal(r.c.state, 'idle'); assert.equal(r.states.at(-1).why, 'timeout')
})

test('activa: latido cada segundo; si el anfitrión calla o la conexión cae, se acaba', () => {
  const r = clientRig()
  r.c.request(H, r.ctx)
  const sid = 'c'.repeat(32)
  r.c.onMessage(H, { k: 'ok', rid: r.last('req').rid, sid }, r.ctx)
  for (let i = 0; i < 5; i++) { r.t += 1000; r.c.onMessage(H, { k: 'hb', sid }, r.ctx); r.c.tick() }
  assert.equal(r.sent.filter((m) => m.k === 'hb').length, 5)
  assert.equal(r.c.state, 'active')
  r.c.onMessage(H, { k: 'hb', sid: 'e'.repeat(32) }, r.ctx) // un latido con otro sid no cuenta
  for (let i = 0; i < 7; i++) { r.t += 1000; r.c.tick() }
  assert.equal(r.c.state, 'idle'); assert.equal(r.states.at(-1).why, 'lost')
  const q = clientRig()
  q.c.request(H, q.ctx); q.c.onMessage(H, { k: 'ok', rid: q.last('req').rid, sid }, q.ctx)
  q.up = false; q.t += 100; q.c.tick()
  assert.equal(q.c.state, 'idle')
})

test('el anfitrión corta («end»): se acaba sin contestar; si paramos nosotros, se le avisa', () => {
  const r = clientRig()
  const sid = 'c'.repeat(32)
  r.c.request(H, r.ctx); r.c.onMessage(H, { k: 'ok', rid: r.last('req').rid, sid }, r.ctx)
  r.c.onMessage(H, { k: 'end', sid: 'e'.repeat(32), why: 'host' }, r.ctx) // sid ajeno: no cuenta
  assert.equal(r.c.state, 'active')
  r.sent.length = 0
  r.c.onMessage(H, { k: 'end', sid, why: 'host' }, r.ctx)
  assert.equal(r.c.state, 'idle'); assert.equal(r.states.at(-1).why, 'host'); assert.equal(r.sent.length, 0)
  const q = clientRig()
  q.c.request(H, q.ctx); q.c.onMessage(H, { k: 'ok', rid: q.last('req').rid, sid }, q.ctx)
  q.c.stop()
  assert.deepEqual(q.last('end'), { k: 'end', sid, why: 'stop' })
  assert.equal(q.c.state, 'idle')
  assert.equal(q.c.input([{ e: 'm', x: 0.5, y: 0.5 }]), 0, 'tras parar no sale nada')
})

test('lo que no es válido no sale (ni de la interfaz comprometida) y el ritmo se limita', () => {
  const r = clientRig()
  r.c.request(H, r.ctx); r.c.onMessage(H, { k: 'ok', rid: r.last('req').rid, sid: 'c'.repeat(32) }, r.ctx)
  assert.equal(r.c.input([{ e: 'k', c: 'MetaLeft', d: 1 }, { e: 'm', x: 2, y: 0 }, null, 5, 'x', { e: 'k', c: 'Delete', d: 1, extra: 1 }]), 0)
  assert.equal(r.c.input('no es una lista'), 0)
  assert.equal(r.c.input(Array.from({ length: 1000 }, () => ({ e: 'm', x: 0.5, y: 0.5 }))) <= 64, true, 'se recorta lo enorme')
  const total = r.sent.filter((m) => m.k === 'in').flatMap((m) => m.evs).length
  assert.ok(total <= P.LIMITS.EV_BURST + 1)
  for (const m of r.sent.filter((x) => x.k === 'in')) assert.ok(m.evs.length <= P.MAX_EVS)
})

test('solo hay una petición a la vez y el anfitrión debe ser una clave válida', () => {
  const r = clientRig()
  assert.equal(r.c.request('corta', r.ctx), false)
  assert.equal(r.c.request(H, r.ctx), true)
  assert.equal(r.c.request(H, r.ctx), false)
  r.c.hostGone('c'.repeat(64), 'sala1'); assert.equal(r.c.state, 'asking')
  r.c.hostGone(H, 'sala1'); assert.equal(r.c.state, 'idle')
  assert.equal(r.c.request(H, { ...r.ctx, send: () => false }), false, 'si no se puede enviar, no se queda esperando')
  assert.equal(r.c.state, 'idle')
})

// ───────────── Los dos juntos ─────────────
/** Anfitrión y controlador unidos por un cable: lo que manda uno lo recibe el otro (con la clave del que lo manda, como hace el nodo). */
function pair(opts = {}) {
  const w = { t: 100_000, hostCalls: [], dialogs: [], up: true, held: new Set(), bad: [] }
  const hostCtx = { id: 'sala1', name: 'Beto', short: 'bbbb2222', room: 'Sala', inCall: () => true, connected: () => w.up, send: (m) => { if (!w.up) return false; w.client.onMessage(H, m, kCtx); return true } }
  const kCtx = { id: 'sala1', connected: () => w.up, send: (m) => { if (!w.up) return false; w.pending.push(m); return true } }
  w.pending = []
  w.client = new RcClient({ now: () => w.t, emit: (s) => (w.cstates ||= []).push(s) })
  w.host = new RcHost({
    now: () => w.t,
    injector: {
      init: async () => {}, moveTo: (x, y) => { if (w.host.state !== 'active') w.bad.push('move') ; w.hostCalls.push(['move', x, y]) },
      button: (b, d) => w.hostCalls.push(['btn', b, d]), wheel: () => {}, key: (k, d) => { if (d && w.host.state !== 'active') w.bad.push('key'); w.hostCalls.push(['key', k.evdev, d]); if (d) w.held.add(k.evdev); else w.held.delete(k.evdev) }, close: () => {}
    },
    confirm: (info, signal) => new Promise((resolve) => { w.dialogs.push({ info, resolve }); signal.addEventListener('abort', () => resolve('deny')) }),
    banner: { show: async () => { w.banner = true }, hide: () => { w.banner = false }, alive: () => w.banner === true },
    shortcut: { register: (fn) => { w.emergency = fn; return true }, unregister: () => { w.emergency = null } },
    display: { open: () => ({ map: (x, y) => ({ x: Math.round(x * 1000), y: Math.round(y * 1000) }), excluded: () => false, stale: () => false }) },
    capability: () => ({ ok: true }), limits: opts.limits
  })
  w.host.setSharing(true)
  /** Entrega al anfitrión lo que haya mandado el controlador. */
  w.deliver = async () => { while (w.pending.length) await w.host.onMessage(K, w.pending.shift(), hostCtx) }
  w.hostCtx = hostCtx
  return w
}

test('de punta a punta: el controlador pide, la persona acepta, se mueve el ratón y al parar todo queda suelto', async () => {
  const w = pair()
  assert.equal(w.client.request(H, w.client.c?.ctx || { id: 'sala1', connected: () => true, send: (m) => { w.pending.push(m); return true } }), true)
  const p = w.deliver(); await flush()
  assert.equal(w.dialogs.length, 1); assert.equal(w.dialogs[0].info.name, 'Beto')
  assert.equal(w.client.state, 'asking')
  w.dialogs[0].resolve('allow'); await p
  assert.equal(w.client.state, 'active'); assert.equal(w.host.state, 'active')
  w.client.input([{ e: 'm', x: 0.25, y: 0.75 }, { e: 'k', c: 'ShiftLeft', d: 1 }, { e: 'd', b: 0, x: 0.25, y: 0.75 }])
  await w.deliver()
  assert.deepEqual(w.hostCalls.slice(0, 4), [['move', 250, 750], ['key', 42, true], ['move', 250, 750], ['btn', 0, true]])
  w.up = true
  w.client.stop()
  await w.deliver()
  assert.equal(w.host.state, 'idle'); assert.equal(w.client.state, 'idle'); assert.equal(w.held.size, 0)
  assert.deepEqual(w.bad, [])
})

test('de punta a punta: la parada de emergencia del anfitrión también para al controlador', async () => {
  const w = pair()
  w.client.request(H, { id: 'sala1', connected: () => true, send: (m) => { w.pending.push(m); return true } })
  const p = w.deliver(); await flush(); w.dialogs[0].resolve('allow'); await p
  assert.equal(w.client.state, 'active')
  w.emergency()
  assert.equal(w.host.state, 'idle'); assert.equal(w.client.state, 'idle')
  assert.equal(w.cstates.at(-1).why, 'host')
})

test('de punta a punta: si se corta el cable, ambos lados paran solos', async () => {
  const w = pair()
  const kc = { id: 'sala1', connected: () => w.up, send: (m) => { if (!w.up) return false; w.pending.push(m); return true } }
  w.client.request(H, kc)
  const p = w.deliver(); await flush(); w.dialogs[0].resolve('allow'); await p
  w.client.input([{ e: 'k', c: 'ControlLeft', d: 1 }]); await w.deliver()
  assert.equal(w.held.size, 1)
  w.up = false
  for (let i = 0; i < 8; i++) { w.t += 1000; w.client.tick(); w.host.tick() }
  assert.equal(w.host.state, 'idle'); assert.equal(w.client.state, 'idle'); assert.equal(w.held.size, 0)
})

// ───────────── Portapapeles y avisos del anfitrión (lado del controlador) ─────────────
function activeRig(clip) {
  const r = clientRig()
  r.got = []
  r.c = new RcClient({ now: () => r.t, emit: (s) => r.states.push(s), onClipText: (t, h) => r.got.push([t, h]) })
  r.c.request(H, r.ctx)
  r.rid = r.last('req').rid
  r.sid = 'c'.repeat(32)
  r.c.onMessage(H, clip ? { k: 'ok', rid: r.rid, sid: r.sid, clip: true } : { k: 'ok', rid: r.rid, sid: r.sid }, r.ctx)
  return r
}

test('portapapeles: solo si el anfitrión lo concedió; enviar y traer con ritmo y tope', () => {
  const no = activeRig(false)
  assert.equal(no.c.clipPush('hola'), false); assert.equal(no.c.clipPull(), false)
  assert.equal(no.sent.filter((m) => m.k === 'cs' || m.k === 'cg').length, 0)
  const r = activeRig(true)
  assert.equal(r.states.at(-1).clip, true)
  assert.equal(r.c.clipPush('hola'), true)
  assert.deepEqual(r.last('cs'), { k: 'cs', sid: r.sid, text: 'hola' })
  assert.ok(P.cleanMsg(r.last('cs')))
  assert.equal(r.c.clipPull(), false, 'sin esperar el tiempo mínimo no se manda')
  r.t += P.LIMITS.CLIP_MIN_MS
  assert.equal(r.c.clipPull(), true); assert.ok(P.cleanMsg(r.last('cg')))
  for (const bad of ['', 'a'.repeat(P.MAX_CLIP_CHARS + 1), 5, null, 'a\ud800']) { r.t += 2000; assert.equal(r.c.clipPush(bad), false) }
  let n = 0
  for (let i = 0; i < 60; i++) { r.t += 2000; r.c.onMessage(H, { k: 'hb', sid: r.sid }, r.ctx); if (r.c.clipPush('x' + i)) n++ }
  assert.equal(n, P.LIMITS.CLIP_MAX_OPS - 2, 'tope de operaciones por sesión')
})

test('portapapeles: solo se acepta lo que se pidió, a tiempo, con el sid de la sesión y de ese anfitrión', () => {
  const r = activeRig(true)
  r.c.onMessage(H, { k: 'cr', sid: r.sid, text: 'sin pedirlo' }, r.ctx)
  assert.deepEqual(r.got, [], 'el anfitrión no puede escribir en nuestro portapapeles por su cuenta')
  r.c.clipPull()
  r.c.onMessage('c'.repeat(64), { k: 'cr', sid: r.sid, text: 'otro' }, r.ctx)
  r.c.onMessage(H, { k: 'cr', sid: 'e'.repeat(32), text: 'sid ajeno' }, r.ctx)
  assert.deepEqual(r.got, [])
  r.c.onMessage(H, { k: 'cr', sid: r.sid, text: 'lo pedido' }, r.ctx)
  assert.deepEqual(r.got, [['lo pedido', H]])
  assert.equal(r.states.at(-1).clipGot, 9)
  r.c.onMessage(H, { k: 'cr', sid: r.sid, text: 'repetido' }, r.ctx)
  assert.equal(r.got.length, 1, 'cada petición admite una sola respuesta')
  r.t += P.LIMITS.CLIP_MIN_MS; r.c.clipPull(); r.t += P.LIMITS.CLIP_PULL_MS + 1
  r.c.onMessage(H, { k: 'cr', sid: r.sid, text: 'tarde' }, r.ctx)
  assert.equal(r.got.length, 1, 'fuera de plazo se descarta')
})

test('avisos del anfitrión («bloqueado» y «libre») llegan a la interfaz sin cambiar el estado ni la sesión', () => {
  const r = activeRig(false)
  r.c.onMessage(H, { k: 'note', sid: r.sid, code: 'blocked' }, r.ctx)
  assert.equal(r.c.state, 'active'); assert.equal(r.states.at(-1).note, 'blocked')
  r.c.onMessage(H, { k: 'note', sid: r.sid, code: 'clear' }, r.ctx)
  assert.equal(r.states.at(-1).note, 'clear')
  const n = r.states.length
  r.c.onMessage(H, { k: 'note', sid: 'e'.repeat(32), code: 'blocked' }, r.ctx) // sid ajeno
  r.c.onMessage('c'.repeat(64), { k: 'note', sid: r.sid, code: 'blocked' }, r.ctx) // otra persona
  assert.equal(r.states.length, n)
})
