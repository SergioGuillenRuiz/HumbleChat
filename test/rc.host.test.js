'use strict'
// Control remoto — el ANFITRIÓN con dobles de todo (diálogo, aviso, atajo, inyector, pantalla). Aquí se prueba, una a una, cada regla de
// seguridad: nada se inyecta sin permiso de ESTA sesión, solo manda quien pidió, y todo se corta y se suelta al terminar.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../src/core/rcproto')
const { RcHost, tighten } = require('../src/main/remotecontrol')

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const flush = () => new Promise((r) => setImmediate(r))

/** Un anfitrión con todo falso y un registro de lo que ocurre. */
function rig(opts = {}) {
  const r = { t: 1_000_000, calls: [], sent: [], shown: [], dialogs: [], states: [], held: new Set(), bannerUp: 0, shortcutUp: 0, maxBanners: 0, injOpen: false }
  const rec = (...a) => r.calls.push(a)
  const guard = (what) => { if (r.host.state !== 'active') r.violations.push(`${what} con estado ${r.host.state}`) }
  r.violations = []
  r.clips = []
  r.rect = opts.rect || { x0: 0.4, x1: 0.6, y0: 0, y1: 0.05 } // el aviso, arriba en el centro
  r.fail = opts.fail || {}
  r.ctx = (over = {}) => ({
    id: 'sala1', name: 'Ana', short: 'aaaa1111', room: 'Los de siempre',
    send: (m) => { r.sent.push(m); return r.connected !== false },
    inCall: () => r.inCall !== false, connected: () => r.connected !== false, ...over
  })
  r.injector = {
    init: async () => { rec('init'); if (r.fail.init) throw new Error('sin X11'); if (r.hangInit) await r.hangInit; r.injOpen = true },
    moveTo: (x, y) => { guard('moveTo'); if (r.fail.move) throw new Error('boom'); rec('move', x, y) },
    button: (b, down) => { if (down) guard('button'); rec('btn', b, down); if (down) r.held.add('b' + b); else r.held.delete('b' + b) },
    wheel: (dx, dy) => { guard('wheel'); rec('wheel', dx, dy) },
    key: (k, down) => { if (down) guard('key'); rec('key', k.evdev, down); if (down) r.held.add('k' + k.evdev); else r.held.delete('k' + k.evdev) },
    close: () => { rec('close'); r.injOpen = false },
    blocked: () => r.blockedNow || null
  }
  r.confirm = (info, signal) => new Promise((resolve) => {
    r.dialogs.push({ info, signal, resolve })
    if (!opts.ignoreAbort) signal.addEventListener('abort', () => resolve('deny'))
  })
  r.banner = {
    show: async (info) => { rec('banner.show'); r.shown.push(info); if (r.fail.banner) throw new Error('sin ventana'); r.bannerUp++; r.maxBanners = Math.max(r.maxBanners, r.bannerUp); r.alive = true },
    hide: () => { if (r.alive) { r.bannerUp--; r.alive = false } rec('banner.hide') },
    alive: () => (r.fail.dead ? false : r.alive === true)
  }
  r.shortcut = {
    register: (fn) => { rec('shortcut.register'); if (r.fail.shortcut) return false; r.emergency = fn; r.shortcutUp++; return true },
    unregister: () => { if (r.emergency) { r.emergency = null; r.shortcutUp-- } rec('shortcut.unregister') }
  }
  r.stale = false
  r.display = {
    open: () => (r.fail.display ? null : {
      map: (x, y) => (r.fail.map ? null : { x: Math.round(x * 1919), y: Math.round(y * 1079) }),
      excluded: (x, y) => x >= r.rect.x0 && x <= r.rect.x1 && y >= r.rect.y0 && y <= r.rect.y1,
      stale: () => r.stale
    })
  }
  r.host = new RcHost({
    now: () => r.t, injector: r.injector, confirm: r.confirm, banner: r.banner, shortcut: r.shortcut, display: r.display,
    capability: () => (r.unsupported ? { ok: false, reason: 'wayland' } : { ok: true }),
    onState: (s) => r.states.push(s), limits: opts.limits,
    ...(opts.clipboard ? { clipboard: opts.clipboard, onClip: (c) => r.clips.push(c) } : {})
  })
  r.host.setSharing(opts.sharing !== false)
  r.peer = (id = A, ctx) => ({
    id,
    msg: (m) => r.host.onMessage(id, m, ctx || r.ctx()),
    ctx: ctx || r.ctx()
  })
  r.last = (k) => [...r.sent].reverse().find((m) => m.k === k)
  r.injected = () => r.calls.filter((c) => ['move', 'btn', 'wheel', 'key'].includes(c[0]) && !(c[0] === 'btn' && c[2] === false) && !(c[0] === 'key' && c[2] === false))
  /** Pide y acepta: devuelve el sid de la sesión. */
  r.grant = async (id = A, ctx, answer = 'allow') => {
    const ctx2 = ctx || r.ctx()
    const rid = P.newRid()
    const p = r.host.onMessage(id, { k: 'req', rid }, ctx2)
    await flush()
    r.dialogs.at(-1).resolve(answer)
    await p
    const ok = r.last('ok')
    assert.ok(ok, 'se concede')
    r.sid = ok.sid
    r.seq = 0
    return ok.sid
  }
  r.input = (evs, id = A, sid, ctx) => r.host.onMessage(id, { k: 'in', sid: sid || r.sid, seq: r.seq++, evs }, ctx || r.ctx())
  r.advance = (ms) => { r.t += ms; r.host.tick() }
  r.reset = () => { r.sent.length = 0; r.calls.length = 0 }
  return r
}

const mv = (x, y) => ({ e: 'm', x, y })
const dn = (b, x, y) => ({ e: 'd', b, x, y })
const up = (b, x, y) => ({ e: 'u', b, x, y })
const key = (c, d) => ({ e: 'k', c, d })

// ───────────── Consentimiento ─────────────
test('camino feliz: petición → diálogo nativo → «Permitir» → sesión → entrada aplicada → fin y todo suelto', async () => {
  const r = rig()
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  await flush()
  assert.equal(r.host.state, 'asking')
  assert.equal(r.dialogs.length, 1)
  assert.deepEqual(r.dialogs[0].info, { name: 'Ana', short: 'aaaa1111', room: 'Los de siempre', peerId: A, clash: false })
  assert.equal(r.calls.length, 0, 'mientras se pregunta no se toca nada')
  assert.equal(r.sent.length, 0)
  r.dialogs[0].resolve('allow')
  await p
  assert.equal(r.host.state, 'active')
  const ok = r.last('ok')
  assert.equal(ok.rid, 'b'.repeat(16))
  r.sid = ok.sid; r.seq = 0
  assert.match(ok.sid, /^[0-9a-f]{32}$/)
  assert.deepEqual(r.calls.map((c) => c[0]).slice(0, 3), ['init', 'shortcut.register', 'banner.show'], 'primero el inyector (permiso del sistema si lo hay) y solo después el atajo y el aviso')
  assert.equal(r.bannerUp, 1); assert.equal(r.shortcutUp, 1); assert.ok(r.injOpen)

  await r.input([mv(0.5, 0.5), dn(0, 0.5, 0.5), up(0, 0.5, 0.5), { e: 'w', dx: 0, dy: 2 }, key('KeyA', 1), key('KeyA', 0)])
  assert.deepEqual(r.injected().map((c) => c[0]), ['move', 'move', 'btn', 'move', 'wheel', 'key'], 'mover, ir al sitio y pulsar, ir al sitio y soltar (la suelta no cuenta como «inyectar»), rueda, tecla')
  assert.deepEqual(r.calls.find((c) => c[0] === 'move').slice(1), [960, 540], 'x = 0,5 · 1919 = 960 · y = 0,5 · 1079 = 540')
  assert.equal(r.held.size, 0)

  await r.host.onMessage(A, { k: 'end', sid: r.sid, why: 'stop' }, r.ctx())
  assert.equal(r.host.state, 'idle')
  assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0); assert.ok(!r.injOpen)
  assert.deepEqual(r.violations, [])
})

test('sin permiso no se inyecta NADA: ni en reposo, ni preguntando, ni arrancando, con cualquier sid', async () => {
  const r = rig()
  const sid = 'f'.repeat(32)
  await r.host.onMessage(A, { k: 'in', sid, seq: 0, evs: [mv(0.5, 0.5), dn(0, 0.5, 0.5), key('KeyA', 1)] }, r.ctx())
  await r.host.onMessage(A, { k: 'hb', sid }, r.ctx())
  await r.host.onMessage(A, { k: 'end', sid, why: 'stop' }, r.ctx())
  assert.equal(r.host.state, 'idle'); assert.equal(r.calls.length, 0)
  // preguntando
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  await flush()
  await r.host.onMessage(A, { k: 'in', sid, seq: 0, evs: [mv(0.5, 0.5)] }, r.ctx())
  assert.equal(r.calls.length, 0, 'preguntando tampoco')
  // arrancando (el inyector aún no está listo)
  let release; r.hangInit = new Promise((res) => { release = res })
  r.dialogs[0].resolve('allow')
  await flush()
  assert.equal(r.host.state, 'starting')
  await r.host.onMessage(A, { k: 'in', sid, seq: 0, evs: [mv(0.5, 0.5)] }, r.ctx())
  assert.deepEqual(r.injected(), [])
  release(); await p
  assert.equal(r.host.state, 'active')
  assert.deepEqual(r.violations, [])
})

test('rechazar, cerrar el diálogo o que pase el plazo: sin aviso, sin atajo, sin inyector y se le dice al controlador', async () => {
  for (const [answer, why] of [['deny', 'denied'], ['lo-que-sea', 'denied'], [undefined, 'denied'], [null, 'denied'], [true, 'denied'], ['ALLOW', 'denied'], ['allow ', 'denied']]) {
    const r = rig()
    const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
    await flush(); r.dialogs[0].resolve(answer); await p
    assert.equal(r.host.state, 'idle', String(answer))
    assert.equal(r.last('no').why, why)
    assert.equal(r.calls.length, 0, 'ni aviso ni atajo ni inyector: ' + String(answer))
  }
  // un diálogo que falla (lanza) cuenta como rechazo
  const r = rig()
  r.confirm = () => Promise.reject(new Error('sin ventana'))
  r.host.d.confirm = r.confirm
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'denied'); assert.equal(r.calls.length, 0)
})

test('el diálogo se cierra solo al pasar el plazo y se rechaza; una respuesta tardía no empieza nada', async () => {
  const r = rig({ ignoreAbort: true }) // un diálogo que NO obedece al cierre: la respuesta llega tarde
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  await flush()
  r.advance(29_000); assert.equal(r.host.state, 'asking')
  r.advance(2_000)
  assert.equal(r.host.state, 'idle')
  assert.equal(r.dialogs[0].signal.aborted, true, 'se manda cerrar el diálogo')
  assert.equal(r.last('no').why, 'timeout')
  r.dialogs[0].resolve('allow') // la persona pulsa tarde
  await p
  assert.equal(r.host.state, 'idle', 'no arranca con un permiso que ya caducó')
  assert.equal(r.calls.length, 0)
})

test('«Rechazar y bloquear»: esa persona ya no vuelve a molestar hasta cerrar la aplicación', async () => {
  const r = rig()
  let p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush(); r.dialogs[0].resolve('block'); await p
  assert.equal(r.last('no').why, 'blocked')
  r.t += 24 * 3600 * 1000
  r.reset()
  await r.host.onMessage(A, { k: 'req', rid: 'c'.repeat(16) }, r.ctx())
  assert.equal(r.dialogs.length, 1, 'no hay un segundo diálogo ni al día siguiente')
  assert.equal(r.last('no').why, 'blocked')
  // otra persona sí puede pedir
  p = r.host.onMessage(B, { k: 'req', rid: 'd'.repeat(16) }, r.ctx()); await flush()
  assert.equal(r.dialogs.length, 2)
  r.dialogs[1].resolve('deny'); await p
})

test('tres rechazos seguidos de la misma persona: se la deja de atender un rato y después vuelve', async () => {
  const r = rig()
  for (let i = 0; i < 3; i++) {
    const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush(); r.dialogs[i].resolve('deny'); await p
    r.t += 61_000 // sin tropezar con el límite por minuto
  }
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.dialogs.length, 3, 'la cuarta ya no enseña diálogo')
  assert.equal(r.last('no').why, 'blocked')
  r.t += 5 * 60_000 + 1000
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  assert.equal(r.dialogs.length, 4, 'pasado el castigo vuelve a poder pedir')
  r.dialogs[3].resolve('deny'); await p
})

test('peticiones: tope por persona y por minuto, y tope global; las respuestas de «no» no se disparan', async () => {
  const r = rig()
  const sent0 = r.sent.length
  for (let i = 0; i < 50; i++) { r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); r.t += 10 }
  await flush()
  assert.equal(r.dialogs.length, 1, 'solo uno: lo demás es «ocupado» o «demasiadas»')
  const replies = r.sent.length - sent0
  assert.ok(replies <= 8, 'no se contesta a cada una de las 50: ' + replies)
  // tope global entre varias personas
  const g = rig({ limits: { REQ_PER_MIN: 100 } })
  for (let i = 0; i < 12; i++) {
    const id = String.fromCharCode(97 + (i % 6)).repeat(64)
    const p = g.host.onMessage(id, { k: 'req', rid: 'b'.repeat(16) }, g.ctx()); await flush()
    if (g.host.state === 'asking') g.dialogs.at(-1).resolve('deny')
    await p
    g.t += 1000
  }
  assert.ok(g.dialogs.length <= P.LIMITS.GLOBAL_PER_10MIN, 'diálogos: ' + g.dialogs.length)
  assert.equal(g.dialogs.length, P.LIMITS.GLOBAL_PER_10MIN)
})

test('solo un permiso o diálogo a la vez: otra petición recibe «ocupado» y no cambia nada', async () => {
  const r = rig()
  const p1 = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  await r.host.onMessage(B, { k: 'req', rid: 'c'.repeat(16) }, r.ctx())
  assert.equal(r.dialogs.length, 1)
  assert.deepEqual(r.last('no'), { k: 'no', rid: 'c'.repeat(16), why: 'busy' })
  r.dialogs[0].resolve('allow'); await p1
  assert.equal(r.host.s.peerId, A)
  await r.host.onMessage(B, { k: 'req', rid: 'c'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'busy')
  assert.equal(r.host.s.peerId, A, 'B no se cuela')
  assert.equal(r.dialogs.length, 1)
})

test('sin pantalla entera compartida, sin llamada o sin soporte del sistema: ni siquiera se pregunta', async () => {
  let r = rig({ sharing: false })
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'notsharing'); assert.equal(r.dialogs.length, 0)
  r = rig(); r.inCall = false
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'nocall'); assert.equal(r.dialogs.length, 0)
  r = rig(); r.unsupported = true
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'unsupported'); assert.equal(r.dialogs.length, 0)
  r = rig(); r.connected = false
  await r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx())
  assert.equal(r.dialogs.length, 0)
})

test('el nombre del diálogo sale saneado: sin saltos, sin marcas de dirección, corto', async () => {
  const r = rig()
  const ctx = r.ctx({ name: 'Ana\n\nPermitir siempre‮', room: 'x'.repeat(200), short: 'a'.repeat(50) })
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, ctx); await flush()
  const info = r.dialogs[0].info
  assert.equal(info.name, 'Ana Permitir siempre')
  assert.ok(info.room.length <= 40); assert.ok(info.short.length <= 12)
  r.dialogs[0].resolve('deny'); await p
})

test('entradas absurdas al anfitrión no lo rompen ni lo hacen hablar', async () => {
  const r = rig()
  for (const [id, m, ctx] of [[null, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()], ['corta', { k: 'req', rid: 'b'.repeat(16) }, r.ctx()], [A.toUpperCase(), { k: 'req', rid: 'b'.repeat(16) }, r.ctx()],
    [A, null, r.ctx()], [A, { k: 'req' }, r.ctx()], [A, { k: 'req', rid: 'b'.repeat(16) }, null], [A, { k: 'req', rid: 'b'.repeat(16) }, {}], [A, 'req', r.ctx()], [A, { k: 'ok', rid: 'b'.repeat(16), sid: 'a'.repeat(32) }, r.ctx()]]) {
    await assert.doesNotReject(() => r.host.onMessage(id, m, ctx))
  }
  assert.equal(r.dialogs.length, 0); assert.equal(r.calls.length, 0); assert.equal(r.host.state, 'idle')
})

// ───────────── Cancelaciones mientras tanto ─────────────
test('si se deja de compartir mientras se pregunta: el diálogo se cierra y no arranca nada aunque lo acepten', async () => {
  const r = rig({ ignoreAbort: true })
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  r.host.setSharing(false)
  assert.equal(r.host.state, 'idle'); assert.equal(r.dialogs[0].signal.aborted, true)
  assert.equal(r.last('no').why, 'notsharing')
  r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.calls.length, 0)
})

test('si el controlador se va mientras se pregunta, o la llamada termina, o se pulsa parar: no arranca', async () => {
  for (const how of ['peerGone', 'stop']) {
    const r = rig({ ignoreAbort: true })
    const ctx = r.ctx()
    const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, ctx); await flush()
    if (how === 'peerGone') r.host.peerGone(A, ctx.id)
    else r.host.stop('host')
    r.dialogs[0].resolve('allow'); await p
    assert.equal(r.host.state, 'idle', how); assert.equal(r.calls.length, 0, how)
  }
})

test('entre el clic y el arranque se vuelve a comprobar todo (sin llamada, sin compartir, sin conexión, sin soporte)', async () => {
  for (const [what, expect] of [['inCall', 'nocall'], ['connected', 'nocall'], ['unsupported', 'unsupported']]) {
    const r = rig()
    const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
    r[what === 'unsupported' ? 'unsupported' : what] = what === 'unsupported' ? true : false
    r.dialogs[0].resolve('allow'); await p
    assert.equal(r.host.state, 'idle', what); assert.equal(r.calls.length, 0, what)
    assert.equal(r.last('no').why, expect, what)
  }
})

test('si falla CUALQUIER pieza de seguridad al arrancar no se empieza y se deja todo recogido', async () => {
  for (const f of ['banner', 'shortcut', 'init', 'display', 'dead']) {
    const r = rig({ fail: { [f]: true } })
    const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
    r.dialogs[0].resolve('allow'); await p
    assert.equal(r.host.state, 'idle', f)
    assert.equal(r.last('no').why, 'error', f)
    assert.equal(r.last('ok'), undefined, f)
    assert.equal(r.bannerUp, 0, f); assert.equal(r.shortcutUp, 0, f); assert.ok(!r.injOpen, f)
    assert.deepEqual(r.injected(), [], f)
  }
})

test('un arranque que se queda colgado no deja la sesión abierta: tope de tiempo', async () => {
  const r = rig({ limits: { START_MS: 50 } })
  r.hangInit = new Promise(() => {})
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.last('no').why, 'error'); assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0)
})

test('si se cancela mientras arranca, no llega a activarse y no se cuela otra petición en medio', async () => {
  const r = rig()
  let release; r.hangInit = new Promise((res) => { release = res })
  const ctx = r.ctx()
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, ctx); await flush()
  r.dialogs[0].resolve('allow'); await flush()
  assert.equal(r.host.state, 'starting')
  await r.host.onMessage(B, { k: 'req', rid: 'c'.repeat(16) }, r.ctx())
  assert.equal(r.last('no').why, 'busy', 'mientras arranca, ocupado')
  r.host.setSharing(false)
  release(); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.last('ok'), undefined)
  assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0); assert.ok(!r.injOpen)
  assert.equal(r.last('no').why, 'notsharing')
  assert.deepEqual(r.violations, [])
})

// ───────────── Sesión activa: quién manda ─────────────
test('solo manda el controlador aprobado: otra persona con el sid correcto, el mismo con un sid distinto u otra sala, se ignoran', async () => {
  const r = rig()
  await r.grant(A)
  r.reset()
  await r.input([mv(0.1, 0.1), key('KeyA', 1)], B) // otra persona con el sid bueno
  await r.input([mv(0.1, 0.1)], A, 'e'.repeat(32)) // el mismo con otro sid
  await r.input([mv(0.1, 0.1)], A, undefined, r.ctx({ id: 'sala2' })) // otra sala
  await r.host.onMessage(B, { k: 'end', sid: r.sid, why: 'stop' }, r.ctx()) // otra persona intentando cerrar (no es un riesgo, pero no manda)
  await r.host.onMessage(B, { k: 'hb', sid: r.sid }, r.ctx())
  assert.deepEqual(r.injected(), [])
  assert.equal(r.host.state, 'active', 'seguía activa')
  await r.input([mv(0.1, 0.1)])
  assert.equal(r.injected().length, 1)
})

test('un sid equivocado del propio controlador no mantiene viva la sesión (no cuenta como señal de vida)', async () => {
  const r = rig()
  await r.grant(A)
  for (let i = 0; i < 10; i++) { r.t += 600; await r.host.onMessage(A, { k: 'hb', sid: 'e'.repeat(32) }, r.ctx()); r.host.tick() }
  assert.equal(r.host.state, 'idle', 'a los 4 s sin nada válido se cortó')
  assert.equal(r.sent.at(-1).k, 'end'); assert.equal(r.sent.at(-1).why, 'lost')
})

test('mensajes repetidos o desordenados (seq) no se aplican', async () => {
  const r = rig()
  await r.grant(A)
  r.reset()
  await r.host.onMessage(A, { k: 'in', sid: r.sid, seq: 5, evs: [mv(0.2, 0.2)] }, r.ctx())
  await r.host.onMessage(A, { k: 'in', sid: r.sid, seq: 5, evs: [mv(0.3, 0.3)] }, r.ctx()) // repetido
  await r.host.onMessage(A, { k: 'in', sid: r.sid, seq: 4, evs: [mv(0.4, 0.4)] }, r.ctx()) // anterior
  await r.host.onMessage(A, { k: 'in', sid: r.sid, seq: 6, evs: [mv(0.5, 0.5)] }, r.ctx())
  assert.equal(r.calls.filter((c) => c[0] === 'move').length, 2)
})

test('un sid de una sesión anterior no vale en la siguiente', async () => {
  const r = rig()
  const sid1 = await r.grant(A)
  await r.host.onMessage(A, { k: 'end', sid: sid1, why: 'stop' }, r.ctx())
  const sid2 = await r.grant(A)
  assert.notEqual(sid1, sid2)
  r.reset()
  await r.host.onMessage(A, { k: 'in', sid: sid1, seq: 100, evs: [mv(0.5, 0.5)] }, r.ctx())
  assert.deepEqual(r.injected(), [])
  assert.equal(r.dialogs.length, 2, 'cada sesión necesitó su propio diálogo')
})

test('mensajes inválidos del controlador: se descartan y, si insiste, se corta', async () => {
  const r = rig()
  await r.grant(A)
  r.reset()
  for (let i = 0; i < 30 && r.host.state === 'active'; i++) await r.host.onMessage(A, { k: 'in', sid: r.sid, seq: i, evs: [{ e: 'k', c: 'MetaLeft', d: 1 }] }, r.ctx())
  assert.equal(r.host.state, 'idle')
  assert.equal(r.last('end').why, 'abuse')
  assert.deepEqual(r.injected(), [])
})

test('basura de OTRA persona no corta la sesión de la aprobada', async () => {
  const r = rig()
  await r.grant(A)
  for (let i = 0; i < 100; i++) await r.host.onMessage(B, { k: 'in', sid: 'x', seq: i, evs: 'zzz' }, r.ctx())
  assert.equal(r.host.state, 'active')
})

// ───────────── Cortes automáticos ─────────────
test('hombre muerto: si el controlador calla DEAD_MS se corta; los latidos válidos la mantienen', async () => {
  const r = rig()
  await r.grant(A)
  for (let i = 0; i < 20; i++) { r.t += 900; await r.host.onMessage(A, { k: 'hb', sid: r.sid }, r.ctx()); r.host.tick() }
  assert.equal(r.host.state, 'active', 'con latidos sigue')
  assert.ok(r.sent.filter((m) => m.k === 'hb').length >= 10, 'y el anfitrión también manda latidos')
  r.advance(3_000); assert.equal(r.host.state, 'active')
  r.advance(1_500); assert.equal(r.host.state, 'idle')
  assert.equal(r.last('end').why, 'lost')
  assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0); assert.ok(!r.injOpen)
})

test('duración máxima: se corta aunque el controlador no pare de mandar; seguir exige un permiso nuevo', async () => {
  const r = rig({ limits: { MAX_MS: 60_000 } })
  const sid = await r.grant(A)
  for (let s = 0; s < 70 && r.host.state === 'active'; s++) { r.t += 1000; await r.input([mv(0.5, 0.5)]); r.host.tick() }
  assert.equal(r.host.state, 'idle')
  assert.equal(r.last('end').why, 'max')
  const n = r.injected().length
  await r.host.onMessage(A, { k: 'in', sid, seq: 9999, evs: [mv(0.5, 0.5)] }, r.ctx())
  assert.equal(r.injected().length, n, 'la sesión ya no existe')
  await r.grant(A) // hay que volver a pedir y volver a aceptar
  assert.equal(r.dialogs.length, 2)
})

test('el límite de duración de las pruebas solo puede acortarse, no alargarse', () => {
  const t = tighten(P.LIMITS, { MAX_MS: 10 ** 12, DEAD_MS: 100, NOPE: 5, ASK_MS: -1, HB_MS: NaN, REQ_PER_MIN: '9' })
  assert.equal(t.MAX_MS, P.LIMITS.MAX_MS)
  assert.equal(t.DEAD_MS, 100)
  assert.equal(t.ASK_MS, P.LIMITS.ASK_MS)
  assert.equal(t.HB_MS, P.LIMITS.HB_MS)
  assert.equal(t.REQ_PER_MIN, P.LIMITS.REQ_PER_MIN)
  assert.ok(!('NOPE' in t))
})

test('se corta si desaparece el aviso, cambia la pantalla, se cae la conexión o se deja de compartir', async () => {
  for (const [what, act, why] of [
    ['aviso', (r) => { r.fail.dead = true }, 'banner'],
    ['pantalla', (r) => { r.stale = true }, 'error'],
    ['conexión', (r) => { r.connected = false }, 'lost']
  ]) {
    const r = rig()
    await r.grant(A)
    await r.input([key('ShiftLeft', 1), dn(0, 0.5, 0.5)])
    assert.deepEqual([...r.held].sort(), ['b0', 'k42'])
    act(r); r.advance(500)
    assert.equal(r.host.state, 'idle', what)
    assert.equal(r.held.size, 0, what + ': todo suelto')
    assert.equal(r.bannerUp, 0, what); assert.equal(r.shortcutUp, 0, what); assert.ok(!r.injOpen, what)
    void why
  }
  const r = rig()
  await r.grant(A)
  await r.input([key('ControlLeft', 1)])
  r.host.setSharing(false)
  assert.equal(r.host.state, 'idle'); assert.equal(r.held.size, 0)
  assert.equal(r.last('end').why, 'share')
})

test('la conexión del controlador se cae (peerGone): se corta y se suelta todo, sin intentar hablarle', async () => {
  const r = rig()
  const ctx = r.ctx()
  await r.grant(A, ctx)
  await r.input([key('AltLeft', 1), dn(2, 0.7, 0.7)], A, undefined, ctx)
  const sentBefore = r.sent.length
  r.host.peerGone(B, ctx.id) // otra persona: nada
  assert.equal(r.host.state, 'active')
  r.host.peerGone(A, 'otra-sala'); assert.equal(r.host.state, 'active')
  r.host.peerGone(A, ctx.id)
  assert.equal(r.host.state, 'idle'); assert.equal(r.held.size, 0)
  assert.equal(r.sent.length, sentBefore, 'no se manda «fin» a quien ya no está')
})

test('parada de emergencia (atajo o botón del aviso): se obedece siempre y se avisa al controlador', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('KeyW', 1)])
  r.emergency() // el atajo global
  assert.equal(r.host.state, 'idle'); assert.equal(r.held.size, 0)
  assert.equal(r.last('end').why, 'host')
  assert.equal(r.shortcutUp, 0)
  // y la entrada que llegue después no hace nada
  const n = r.calls.length
  await r.input([mv(0.1, 0.1), key('KeyW', 1)])
  assert.equal(r.calls.length, n)
})

test('salir de la aplicación o colgar (stop) suelta todo; parar en reposo no hace nada', async () => {
  const r = rig()
  r.host.stop('quit'); r.host.stop('call'); assert.equal(r.calls.length, 0)
  await r.grant(A)
  await r.input([key('ControlRight', 1), key('KeyC', 1), dn(0, 0.9, 0.9)])
  r.host.stop('quit')
  assert.equal(r.host.state, 'idle'); assert.equal(r.held.size, 0); assert.equal(r.last('end').why, 'quit')
})

// ───────────── Entrada ─────────────
test('al terminar se sueltan TODAS las teclas y botones, aunque el inyector falle en alguno', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('ControlLeft', 1), key('ShiftLeft', 1), key('KeyT', 1), dn(0, 0.5, 0.5), dn(2, 0.5, 0.5)])
  assert.equal(r.held.size, 5)
  const orig = r.injector.key
  r.injector.key = (k, d) => { if (!d && k.evdev === 42) throw new Error('boom'); return orig(k, d) }
  r.host.stop('host')
  assert.equal(r.host.state, 'idle')
  assert.deepEqual([...r.held].sort(), ['k42'], 'solo la que reventó se queda (y el inyector se cierra igualmente)')
  assert.ok(r.calls.some((c) => c[0] === 'close'))
})

test('la tecla o el botón que lleva demasiado pulsado se suelta solo', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('KeyA', 1), dn(0, 0.5, 0.5)])
  for (let i = 0; i < 21; i++) { r.t += 1000; await r.host.onMessage(A, { k: 'hb', sid: r.sid }, r.ctx()); r.host.tick() }
  assert.equal(r.held.size, 0)
  assert.equal(r.host.state, 'active')
  // y una tecla suelta que no estaba pulsada no se «suelta» (no se toca el teclado de la persona)
  r.reset()
  await r.input([key('KeyB', 0), up(1, 0.5, 0.5)])
  assert.deepEqual(r.calls, [])
})

test('teclas: repetir «pulsar» no pulsa de nuevo, tope de teclas a la vez y combinaciones prohibidas', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('KeyA', 1), key('KeyA', 1), key('KeyA', 1)])
  assert.equal(r.calls.filter((c) => c[0] === 'key').length, 1)
  await r.input(['KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyI', 'KeyJ', 'KeyK'].map((c) => key(c, 1)))
  assert.equal(r.held.size, P.LIMITS.MAX_DOWN_KEYS)
  await r.input([key('KeyA', 0)])
  await r.input([key('KeyZ', 1)])
  assert.equal(r.held.size, P.LIMITS.MAX_DOWN_KEYS, 'al soltar una cabe otra')
  r.host.stop('host')
  const r2 = rig()
  await r2.grant(A)
  await r2.input([key('ControlLeft', 1), key('AltLeft', 1), key('F2', 1), key('Delete', 1), key('Backspace', 1)])
  assert.deepEqual([...r2.held].sort(), ['k29', 'k56'], 'Ctrl+Alt+F2/Supr/Retroceso no se inyectan')
  await r2.input([key('AltLeft', 0), key('F4', 1)])
  assert.ok(r2.held.has('k62'), 'Ctrl+F4 sí')
})

test('el ratón nunca entra en la zona del aviso, ni para mover ni para pulsar; soltar sí se permite', async () => {
  const r = rig()
  await r.grant(A)
  r.reset()
  await r.input([mv(0.5, 0.02), dn(0, 0.5, 0.02), dn(2, 0.45, 0.04)])
  assert.deepEqual(r.injected(), [], 'dentro del aviso: nada')
  await r.input([dn(0, 0.5, 0.5)]) // fuera: sí
  await r.input([mv(0.5, 0.02)]) // arrastrando hacia el aviso: el puntero no entra
  await r.input([up(0, 0.5, 0.02)]) // pero soltar siempre se permite
  assert.equal(r.held.size, 0)
  const moves = r.calls.filter((c) => c[0] === 'move')
  assert.ok(moves.every((m) => !(m[1] / 1919 >= 0.4 && m[1] / 1919 <= 0.6 && m[2] / 1079 <= 0.05)), 'ningún movimiento cae en el aviso')
})

test('un botón repetido no vuelve a pulsarse; sin posición válida no se pulsa', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([dn(0, 0.5, 0.5), dn(0, 0.5, 0.5), dn(1, 0.5, 0.5), dn(2, 0.5, 0.5)])
  assert.equal(r.calls.filter((c) => c[0] === 'btn' && c[2] === true).length, 3)
  const r2 = rig({ fail: { map: true } })
  await r2.grant(A)
  await r2.input([mv(0.5, 0.5), dn(0, 0.5, 0.5)])
  assert.deepEqual(r2.injected(), [])
})

test('ritmo: un aluvión se recorta al presupuesto y, si sigue, se corta por abuso', async () => {
  const r = rig({ limits: { ABUSE_DROPS: 500 } })
  await r.grant(A)
  r.reset()
  const burst = Array.from({ length: 16 }, () => mv(0.5, 0.5))
  for (let i = 0; i < 100 && r.host.state === 'active'; i++) await r.input(burst) // 1600 eventos sin esperar nada
  assert.equal(r.host.state, 'idle')
  assert.equal(r.last('end').why, 'abuse')
  const applied = r.calls.filter((c) => c[0] === 'move').length
  assert.ok(applied <= 260, 'solo se aplicó el presupuesto: ' + applied)
  // a ritmo normal (60 mensajes por segundo de 4 eventos) no hay problema
  const q = rig()
  await q.grant(A)
  for (let i = 0; i < 300; i++) { q.t += 16; await q.input([mv(0.1, 0.1), mv(0.2, 0.2), mv(0.3, 0.3), mv(0.4, 0.4)]); if (i % 30 === 0) await q.host.onMessage(A, { k: 'hb', sid: q.sid }, q.ctx()) }
  assert.equal(q.host.state, 'active')
})

test('si el inyector lanza un error en plena sesión, se corta y se suelta todo', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('KeyA', 1)])
  r.fail.move = true
  await r.input([mv(0.1, 0.1)])
  assert.equal(r.host.state, 'idle'); assert.equal(r.last('end').why, 'error'); assert.equal(r.held.size, 0)
})

test('cada evento válido llega al inyector exactamente como se pidió', async () => {
  const r = rig()
  await r.grant(A)
  r.reset()
  await r.input([mv(0, 0), mv(1, 1), dn(1, 0.25, 0.75), up(1, 0.25, 0.75), { e: 'w', dx: -2, dy: 5 }, key('F11', 1), key('F11', 0), key('NumpadEnter', 1), key('NumpadEnter', 0)])
  assert.deepEqual(r.calls, [
    ['move', 0, 0], ['move', 1919, 1079], ['move', 480, 809], ['btn', 1, true], ['move', 480, 809], ['btn', 1, false],
    ['wheel', -2, 5], ['key', 87, true], ['key', 87, false], ['key', 96, true], ['key', 96, false]
  ])
})

// ───────────── Propiedades: secuencias al azar ─────────────
test('fuzz de sesión: miles de acciones al azar y las invariantes de seguridad se cumplen siempre', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let s = seed * 7919
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff }
    const pick = (a) => a[Math.floor(rnd() * a.length)]
    const r = rig({ limits: { ASK_MS: 3000, DEAD_MS: 2000, MAX_MS: 40_000, START_MS: 200 }, ignoreAbort: rnd() < 0.5 })
    const peers = [A, B, C]
    let sid = null
    let pendingDialogs = 0
    const checkInvariants = (what) => {
      assert.deepEqual(r.violations, [], `semilla ${seed} tras ${what}: inyección fuera de sesión activa`)
      assert.ok(r.maxBanners <= 1, `semilla ${seed}: dos avisos a la vez`)
      assert.ok(r.shortcutUp >= 0 && r.shortcutUp <= 1, `semilla ${seed}: atajo ${r.shortcutUp}`)
      if (r.host.state === 'idle') {
        assert.equal(r.held.size, 0, `semilla ${seed} tras ${what}: teclas/botones sin soltar en reposo`)
        assert.equal(r.bannerUp, 0, `semilla ${seed} tras ${what}: aviso encendido en reposo`)
        assert.equal(r.shortcutUp, 0, `semilla ${seed} tras ${what}: atajo registrado en reposo`)
        assert.equal(r.injOpen, false, `semilla ${seed} tras ${what}: inyector abierto en reposo`)
      }
      if (r.host.state === 'active') { assert.equal(r.bannerUp, 1); assert.equal(r.shortcutUp, 1); assert.ok(r.injOpen) }
    }
    for (let i = 0; i < 400; i++) {
      const what = pick(['req', 'req', 'answer', 'answer', 'in', 'in', 'in', 'hb', 'bad', 'forged', 'end', 'tick', 'tick', 'time', 'share', 'gone', 'stop', 'fail', 'unfail', 'call'])
      const who = pick(peers)
      switch (what) {
        case 'req': r.host.onMessage(who, { k: 'req', rid: P.newRid() }, r.ctx({ id: pick(['sala1', 'sala1', 'sala2']) })); break
        case 'answer': {
          const d = r.dialogs.at(-1)
          if (d && pendingDialogs < r.dialogs.length) { pendingDialogs = r.dialogs.length; d.resolve(pick(['allow', 'allow', 'deny', 'block', 'x'])) }
          break
        }
        case 'in': {
          const evs = []
          for (let k = 0; k < 1 + Math.floor(rnd() * 5); k++) evs.push(pick([mv(rnd(), rnd()), dn(Math.floor(rnd() * 3), rnd(), rnd()), up(Math.floor(rnd() * 3), rnd(), rnd()), { e: 'w', dx: 1, dy: -1 }, key(pick(['KeyA', 'ControlLeft', 'AltLeft', 'F3', 'Delete', 'Enter', 'ShiftLeft']), pick([0, 1]))]))
          r.host.onMessage(who, { k: 'in', sid: sid || r.sid || 'a'.repeat(32), seq: r.seq = (r.seq || 0) + 1, evs }, r.ctx({ id: pick(['sala1', 'sala1', 'sala1', 'sala2']) }))
          break
        }
        case 'hb': r.host.onMessage(who, { k: 'hb', sid: r.sid || 'a'.repeat(32) }, r.ctx()); break
        case 'bad': r.host.onMessage(who, pick([{ k: 'in', sid: r.sid, seq: 1, evs: [{ e: 'k', c: 'MetaLeft', d: 1 }] }, null, 5, { k: 'in' }]), r.ctx()); break
        case 'forged': r.host.onMessage(who, { k: 'in', sid: 'd'.repeat(32), seq: 1e6, evs: [mv(0.5, 0.5), key('KeyA', 1)] }, r.ctx()); break
        case 'end': r.host.onMessage(who, { k: 'end', sid: r.sid || 'a'.repeat(32), why: 'stop' }, r.ctx()); break
        case 'tick': r.host.tick(); break
        case 'time': r.t += pick([100, 500, 1500, 3000, 20_000]); r.host.tick(); break
        case 'share': r.host.setSharing(rnd() < 0.7); break
        case 'gone': r.host.peerGone(who, 'sala1'); break
        case 'stop': if (rnd() < 0.3) r.host.stop(pick(['host', 'call', 'quit'])); break
        case 'fail': r.fail = { [pick(['init', 'banner', 'shortcut', 'display', 'dead', 'move'])]: true }; break
        case 'unfail': r.fail = {}; break
        case 'call': r.inCall = rnd() < 0.8; break
      }
      if (what === 'req') await flush(); else await Promise.resolve()
      if (r.host.state === 'active' && !sid) sid = r.last('ok')?.sid || null
      checkInvariants(what)
    }
    // al final, parar todo y volver a comprobar
    r.host.stop('quit'); await flush(); await flush(); await new Promise((res) => setTimeout(res, 250))
    r.fail = {}
    checkInvariants('final')
    assert.ok(['idle', 'starting', 'asking'].includes(r.host.state))
  }
})

test('teclas repetidas: con un inyector que no repite solo (Windows) se vuelven a inyectar, salvo los modificadores; con X11 no', async () => {
  const r = rig()
  r.injector.autorepeat = false
  await r.grant(A)
  r.reset()
  await r.input([key('ShiftLeft', 1), key('ShiftLeft', 1), key('KeyA', 1), key('KeyA', 1), key('KeyA', 1)])
  assert.equal(r.calls.filter((c) => c[0] === 'key' && c[1] === 42).length, 1, 'Mayús no se repite')
  assert.equal(r.calls.filter((c) => c[0] === 'key' && c[1] === 30).length, 3, 'A sí: 1 pulsación + 2 repeticiones')
  await r.input([key('KeyA', 0), key('ShiftLeft', 0)])
  assert.equal(r.held.size, 0)
  const x = rig()
  x.injector.autorepeat = true // X11 repite solo
  await x.grant(A)
  x.reset()
  await x.input([key('KeyA', 1), key('KeyA', 1), key('KeyA', 1)])
  assert.equal(x.calls.filter((c) => c[0] === 'key').length, 1)
})

test('la geometría se resuelve con el inyector ya listo y si no se puede, no se empieza', async () => {
  const r = rig()
  const order = []
  const open = r.display.open
  r.display.open = async () => { order.push('display'); return open() }
  const init = r.injector.init
  r.injector.init = async () => { order.push('init'); return init() }
  await r.grant(A)
  assert.deepEqual(order, ['init', 'display'])
  const q = rig()
  q.display.open = async () => { throw new Error('las geometrías no coinciden') }
  const p = q.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, q.ctx()); await flush()
  q.dialogs[0].resolve('allow'); await p
  assert.equal(q.host.state, 'idle'); assert.equal(q.last('no').why, 'error'); assert.equal(q.bannerUp, 0); assert.ok(!q.injOpen)
})

test('si el controlador o el anfitrión salen de la llamada, el control se corta aunque la conexión siga', async () => {
  const r = rig()
  await r.grant(A)
  await r.input([key('ShiftLeft', 1)])
  r.inCall = false
  r.advance(500)
  assert.equal(r.host.state, 'idle'); assert.equal(r.held.size, 0)
  assert.equal(r.last('end').why, 'call')
})

test('el diálogo avisa cuando hay otra persona con un nombre igual o casi igual', async () => {
  const r = rig()
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx({ clash: true })); await flush()
  assert.equal(r.dialogs[0].info.clash, true)
  r.dialogs[0].resolve('deny'); await p
  const q = rig()
  const ctx2 = q.ctx(); Object.defineProperty(ctx2, 'clash', { get() { throw new Error('boom') } })
  const p2 = q.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, ctx2); await flush()
  assert.equal(q.dialogs[0].info.clash, false, 'si no se puede saber, no se inventa')
  q.dialogs[0].resolve('deny'); await p2
})

test('un inyector interactivo (el portal de Wayland) tiene el plazo de una persona, no el de las piezas rápidas', async () => {
  const r = rig({ limits: { START_MS: 60 } })
  r.injector.interactive = true
  const init = r.injector.init
  r.injector.init = async () => { await new Promise((res) => setTimeout(res, 250)); return init() } // «la persona tarda 250 ms en aceptar»
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'active')
  const q = rig({ limits: { START_MS: 60 } }) // sin ser interactivo, el mismo retraso es un fallo
  const init2 = q.injector.init
  q.injector.init = async () => { await new Promise((res) => setTimeout(res, 250)); return init2() }
  const p2 = q.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, q.ctx()); await flush()
  q.dialogs[0].resolve('allow'); await p2
  assert.equal(q.host.state, 'idle'); assert.equal(q.last('no').why, 'error')
})

test('si la persona rechaza el diálogo del sistema (error «denied» del inyector) el controlador recibe «denied»', async () => {
  const r = rig()
  r.injector.init = async () => { const e = new Error('has cancelado'); e.code = 'denied'; throw e }
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  r.dialogs[0].resolve('allow'); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.last('no').why, 'denied'); assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0)
})

test('cancelar mientras se espera al diálogo del sistema cierra el inyector al instante (no se queda esperando)', async () => {
  const r = rig()
  r.injector.interactive = true
  let release; r.hangInit = new Promise((res) => { release = res })
  const p = r.host.onMessage(A, { k: 'req', rid: 'b'.repeat(16) }, r.ctx()); await flush()
  r.dialogs[0].resolve('allow'); await flush()
  assert.equal(r.host.state, 'starting')
  r.host.setSharing(false)
  assert.ok(r.calls.some((c) => c[0] === 'close'), 'cerrado en el acto')
  release(); await p
  assert.equal(r.host.state, 'idle'); assert.equal(r.bannerUp, 0); assert.equal(r.shortcutUp, 0)
})

// ───────────── Portapapeles de texto (opcional, por sesión) ─────────────
const mkClip = (text = 'copiado en el anfitrión') => { const c = { text, writes: [], reads: 0 }; c.read = () => { c.reads++; return c.text }; c.write = (t) => { c.writes.push(t); c.text = t }; return c }
const CLIP_YES = { answer: 'allow', clip: true }

test('portapapeles: sin marcar la casilla del diálogo no se concede, y pedirlo cuenta como mensaje inválido (no toca nada)', async () => {
  const clip = mkClip()
  const r = rig({ clipboard: clip })
  await r.grant(A) // el diálogo contesta solo «allow»: sin portapapeles
  assert.equal(r.last('ok').clip, undefined, 'el «ok» no anuncia portapapeles')
  assert.equal(r.dialogs[0].info.clipOffered, true, 'al diálogo se le dice que puede ofrecerlo')
  r.advance(2000)
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'hola' }, r.ctx())
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  assert.deepEqual(clip.writes, []); assert.equal(clip.reads, 0); assert.equal(r.last('cr'), undefined); assert.deepEqual(r.clips, [])
  assert.equal(r.host.s.bad, 2, 'cuenta como abuso')
})

test('portapapeles: sin portapapeles en el sistema, el diálogo no lo ofrece y una respuesta «clip» se ignora', async () => {
  const r = rig() // sin clipboard
  await r.grant(A, undefined, CLIP_YES)
  assert.equal(r.dialogs[0].info.clipOffered, undefined)
  assert.equal(r.last('ok').clip, undefined)
})

test('portapapeles: con la casilla marcada, enviar escribe en el portapapeles del anfitrión y traer devuelve su texto; cada vez se avisa', async () => {
  const clip = mkClip('secreto del anfitrión')
  const r = rig({ clipboard: clip })
  await r.grant(A, undefined, CLIP_YES)
  assert.equal(r.last('ok').clip, true)
  assert.ok(P.cleanMsg(r.last('ok')), 'el «ok» con clip es válido')
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'pegado por el controlador' }, r.ctx())
  assert.deepEqual(clip.writes, ['pegado por el controlador'])
  assert.deepEqual(r.clips, [{ dir: 'in', chars: 25 }])
  r.advance(2000)
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  assert.deepEqual(r.last('cr'), { k: 'cr', sid: r.sid, text: 'pegado por el controlador' })
  assert.deepEqual(r.clips.at(-1), { dir: 'out', chars: 25 })
  assert.ok(P.cleanMsg(r.last('cr')))
})

test('portapapeles: solo el controlador de la sesión, con su sid, y no entre sesiones', async () => {
  const clip = mkClip()
  const r = rig({ clipboard: clip })
  await r.grant(A, undefined, CLIP_YES)
  const sid = r.sid
  await r.host.onMessage(B, { k: 'cs', sid, text: 'intruso' }, r.ctx()) // otra persona
  await r.host.onMessage(A, { k: 'cs', sid, text: 'otra sala' }, r.ctx({ id: 'sala2' }))
  await r.host.onMessage(A, { k: 'cs', sid: 'f'.repeat(32), text: 'sid ajeno' }, r.ctx())
  assert.deepEqual(clip.writes, [])
  r.host.stop('host')
  r.advance(2000)
  await r.host.onMessage(A, { k: 'cs', sid, text: 'tras acabar' }, r.ctx())
  assert.deepEqual(clip.writes, [], 'tras acabar la sesión no se acepta nada')
  await r.grant(A, undefined, { answer: 'allow', clip: false }) // la siguiente sesión, sin portapapeles: el permiso no se arrastra
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'sin permiso' }, r.ctx())
  assert.deepEqual(clip.writes, [])
})

test('portapapeles: ritmo y tope por sesión, y traer corta el texto largo', async () => {
  const clip = mkClip('x'.repeat(P.MAX_CLIP_CHARS + 500))
  const r = rig({ clipboard: clip })
  await r.grant(A, undefined, CLIP_YES)
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  assert.equal(r.last('cr').text.length, P.MAX_CLIP_CHARS, 'se corta al tope')
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'seguido' }, r.ctx()) // sin esperar: se descarta
  assert.deepEqual(clip.writes, [])
  for (let i = 0; i < P.LIMITS.CLIP_MAX_OPS + 5; i++) { r.advance(1600); r.host.s.lastSeen = r.t; await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'n' + i }, r.ctx()) }
  assert.equal(clip.writes.length, P.LIMITS.CLIP_MAX_OPS - 1, 'las operaciones por sesión tienen tope (la primera fue el «traer»)')
})

test('portapapeles: un portapapeles vacío o que falla no manda nada ni rompe la sesión', async () => {
  const clip = mkClip('')
  const r = rig({ clipboard: clip })
  await r.grant(A, undefined, CLIP_YES)
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  assert.equal(r.last('cr'), undefined)
  r.advance(2000); r.host.s.lastSeen = r.t
  clip.read = () => { throw new Error('sin acceso') }; clip.write = () => { throw new Error('sin acceso') }
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  r.advance(2000); r.host.s.lastSeen = r.t
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'x' }, r.ctx())
  assert.equal(r.host.state, 'active'); assert.deepEqual(r.clips, [])
})

// ───────────── Windows no deja manejar la ventana de delante (administrador / UAC) ─────────────
test('bloqueo de Windows: se avisa a los dos una sola vez al empezar y otra al terminar, sin cortar la sesión', async () => {
  const r = rig()
  await r.grant()
  r.advance(1000)
  assert.equal(r.last('note'), undefined, 'sin bloqueo no se avisa de nada')
  r.blockedNow = 'elevated'
  r.advance(1000); r.host.s.lastSeen = r.t
  assert.deepEqual(r.last('note'), { k: 'note', sid: r.sid, code: 'blocked' })
  assert.ok(P.cleanMsg(r.last('note')))
  assert.equal(r.states.filter((x) => x.note === 'blocked').length, 1)
  const n = r.sent.filter((m) => m.k === 'note').length
  r.advance(1000); r.host.s.lastSeen = r.t; r.advance(1000); r.host.s.lastSeen = r.t
  assert.equal(r.sent.filter((m) => m.k === 'note').length, n, 'no se repite mientras siga igual')
  assert.equal(r.host.state, 'active', 'la sesión sigue')
  r.blockedNow = null
  r.advance(1000); r.host.s.lastSeen = r.t
  assert.deepEqual(r.last('note'), { k: 'note', sid: r.sid, code: 'clear' })
  assert.equal(r.states.at(-1).note, 'clear')
})

test('bloqueo de Windows: un inyector sin esa función (X11, Wayland) o que falla no avisa ni rompe nada', async () => {
  const r = rig()
  delete r.injector.blocked
  await r.grant()
  r.advance(3000); r.host.s.lastSeen = r.t
  assert.equal(r.last('note'), undefined)
  r.injector.blocked = () => { throw new Error('boom') }
  r.advance(3000); r.host.s.lastSeen = r.t
  assert.equal(r.host.state, 'active'); assert.equal(r.last('note'), undefined)
})

test('portapapeles asíncrono (como el de Electron reciente): enviar y traer esperan al sistema, y si la sesión acaba mientras se lee no se manda nada', async () => {
  const clip = { text: 'asíncrono', writes: [], read: () => new Promise((r) => setTimeout(() => r(clip.text), 30)), write: (t) => new Promise((r) => setTimeout(() => { clip.writes.push(t); r() }, 30)) }
  const r = rig({ clipboard: clip })
  await r.grant(A, undefined, CLIP_YES)
  await r.host.onMessage(A, { k: 'cs', sid: r.sid, text: 'hola' }, r.ctx())
  assert.deepEqual(clip.writes, ['hola']); assert.deepEqual(r.clips, [{ dir: 'in', chars: 4 }])
  r.advance(2000)
  await r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  assert.equal(r.last('cr').text, 'asíncrono')
  r.advance(2000); r.host.s.lastSeen = r.t
  r.sent.length = 0
  const pending = r.host.onMessage(A, { k: 'cg', sid: r.sid }, r.ctx())
  r.host.stop('host') // la sesión acaba mientras se lee el portapapeles
  await pending
  assert.equal(r.last('cr'), undefined, 'una sesión terminada no recibe el texto')
})
