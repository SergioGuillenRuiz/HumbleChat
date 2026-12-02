'use strict'
// Calidad automática según los recursos del equipo (perflogic.js y perfsample.js): la decisión es pura y se prueba sin sistema.
const test = require('node:test')
const assert = require('node:assert/strict')

const L = () => import('../src/renderer/perflogic.js')
const S = require('../src/main/perfsample')
const FAST = { downAfterMs: 1000, downEveryMs: 1000, upAfterMs: 5000, upEveryMs: 5000, banMs: 20000, banMaxMs: 80000, justUpMs: 15000 }
const run = (L_, st, sample, from, to, step = 500) => { let t = from; for (; t <= to; t += step) st = L_.perfStep(st, sample, t, FAST); return st }

test('loadOf: la peor señal manda, y la memoria y el retraso solo cuentan cuando son malos', async () => {
  const { loadOf } = await L()
  assert.equal(loadOf({ cpu: 0.3, memFree: 0.5, lagMs: 5 }), 0.3)
  assert.equal(loadOf({ cpu: 0.3, memFree: 0.04 }), 0.95)
  assert.equal(loadOf({ cpu: 0.3, memFree: 0.1 }), 0.8)
  assert.equal(loadOf({ cpu: 0.3, lagMs: 300 }), 0.95)
  assert.equal(loadOf({ cpu: 0.3, lagMs: 150 }), 0.8)
  assert.equal(loadOf({ cpu: 0.99, memFree: 0.9, lagMs: 0 }), 0.99)
  assert.equal(loadOf({}), 0); assert.equal(loadOf({ cpu: null, memFree: NaN, lagMs: undefined }), 0)
  assert.equal(loadOf({ cpu: 7 }), 1); assert.equal(loadOf({ cpu: -2 }), 0)
})

test('arranca en el nivel 3 y, con el equipo holgado, no cambia nunca', async () => {
  const P = await L()
  let st = P.perfInit()
  assert.equal(st.tier, 3)
  st = run(P, st, { cpu: 0.3, memFree: 0.5, lagMs: 3 }, 0, 600000)
  assert.equal(st.tier, 3)
})

test('con el sistema ahogado baja un nivel cada pocos segundos hasta el mínimo, y no más', async () => {
  const P = await L()
  let st = P.perfInit()
  const seen = []
  for (let t = 0; t <= 20000; t += 500) { st = P.perfStep(st, { cpu: 0.97 }, t, FAST); if (seen.at(-1) !== st.tier) seen.push(st.tier) }
  assert.deepEqual(seen, [3, 2, 1, 0])
  st = run(P, st, { cpu: 1 }, 20500, 60000)
  assert.equal(st.tier, 0)
})

test('un pico corto no baja nada: hace falta seguir ahogado el tiempo seguido', async () => {
  const P = await L()
  let st = P.perfInit()
  for (let t = 0; t < 60000; t += 500) st = P.perfStep(st, { cpu: (t % 3000) < 700 ? 0.99 : 0.4 }, t, FAST)
  assert.equal(st.tier, 3)
})

test('zona intermedia: ni baja ni sube, y reinicia la cuenta', async () => {
  const P = await L()
  let st = { ...P.perfInit(), tier: 1 }
  st = run(P, st, { cpu: 0.7 }, 0, 100000)
  assert.equal(st.tier, 1)
  // si a medias hay un instante «intermedio», la espera para subir empieza de nuevo
  st = run(P, st, { cpu: 0.3 }, 100000, 103000)
  st = P.perfStep(st, { cpu: 0.7 }, 103500, FAST)
  st = run(P, st, { cpu: 0.3 }, 104000, 107000)
  assert.equal(st.tier, 1)
})

test('con holgura sostenida sube de uno en uno, hasta el 3', async () => {
  const P = await L()
  let st = { ...P.perfInit(), tier: 0 }
  const seen = []
  for (let t = 0; t <= 40000; t += 500) { st = P.perfStep(st, { cpu: 0.2, memFree: 0.6, lagMs: 0 }, t, FAST); if (seen.at(-1) !== st.tier) seen.push(st.tier) }
  assert.deepEqual(seen, [0, 1, 2, 3])
})

test('si al subir vuelve a ahogarse, ese nivel se castiga un rato (más largo si insiste) en vez de oscilar', async () => {
  const P = await L()
  let st = { ...P.perfInit(), tier: 2 }
  let t = 0
  const ups = []
  // ciclo: holgado → sube a 3 → se ahoga → baja a 2 → …
  for (let c = 0; c < 4; c++) {
    const before = st.tier
    for (; t < 400000 && st.tier === before; t += 500) st = P.perfStep(st, { cpu: 0.2 }, t, FAST)
    if (st.tier === 3) ups.push(t)
    for (let k = 0; k < 8 && st.tier === 3; k++, t += 500) st = P.perfStep(st, { cpu: 0.99 }, t, FAST)
    assert.equal(st.tier, 2, 'se ahoga y baja')
  }
  assert.equal(ups.length, 4)
  const gaps = ups.slice(1).map((u, i) => u - ups[i])
  assert.ok(gaps[0] > FAST.banMs, `tras el primer fallo espera más que el castigo (${gaps[0]} ms)`)
  assert.ok(gaps[1] > gaps[0], 'si insiste, el castigo crece')
  // mientras dura el castigo no sube aunque haya holgura
  st = { ...P.perfInit(), tier: 2, banTier: 3, banUntil: 1_000_000 }
  st = run(P, st, { cpu: 0.1 }, 0, 200000)
  assert.equal(st.tier, 2)
  st = run(P, st, { cpu: 0.1 }, 1_000_000, 1_020000)
  assert.equal(st.tier, 3, 'pasado el castigo, vuelve a probar')
})

test('efectos de cada nivel: peldaños, cámara y adornos de la interfaz', async () => {
  const P = await L()
  assert.deepEqual([3, 2, 1, 0].map(P.rungOffset), [0, 1, 2, 3])
  assert.equal(P.rungOffset(9), 0); assert.equal(P.rungOffset(-4), 3)
  assert.deepEqual(P.camQuality(3), { scale: 1, fps: 30 })
  const cams = [3, 2, 1, 0].map(P.camQuality)
  for (let i = 1; i < cams.length; i++) { assert.ok(cams[i].scale > cams[i - 1].scale); assert.ok(cams[i].fps < cams[i - 1].fps) }
  assert.deepEqual([3, 2, 1, 0].map(P.liteUi), [false, true, true, true])
  assert.equal(P.perfLabel(3), 'completa'); assert.equal(P.perfLabel(0), 'mínima'); assert.equal(P.perfLabel(99), 'completa')
})

test('perfStep no muta el estado anterior', async () => {
  const P = await L()
  const st = P.perfInit()
  const copy = JSON.stringify(st)
  P.perfStep(st, { cpu: 1 }, 100000, FAST)
  assert.equal(JSON.stringify(st), copy)
})

// ───────────── Muestreo del sistema ─────────────
const cpus = (a) => a.map(([user, sys, idle]) => ({ times: { user, nice: 0, sys, idle, irq: 0 } }))

test('perfsample: uso del procesador entre dos muestras (todo el sistema) y null si no hay datos', () => {
  let c = cpus([[100, 100, 800], [100, 100, 800]])
  const os = { cpus: () => c, totalmem: () => 1000, freemem: () => 250 }
  const s = S.createSampler({ os, platform: 'win32' })
  assert.deepEqual(s.sample(), { cpu: null, memFree: 0.25 }, 'sin tiempo transcurrido no hay medida')
  c = cpus([[150, 150, 900], [350, 150, 900]]) // desde la muestra anterior: 600 de tiempo total, 200 de reposo
  const r = s.sample()
  assert.ok(Math.abs(r.cpu - 2 / 3) < 1e-9, `${r.cpu}`)
  c = cpus([[150, 150, 1900], [350, 150, 1900]])
  assert.ok(s.sample().cpu < 0.01, 'sistema en reposo')
})

test('perfsample: en Linux la memoria es «MemAvailable» (la libre sola engaña), con respaldo si no se puede leer', () => {
  const os = { cpus: () => cpus([[1, 1, 1]]), totalmem: () => 8_000_000_000, freemem: () => 400_000_000 }
  const meminfo = 'MemTotal:       16000000 kB\nMemFree:          500000 kB\nMemAvailable:    8000000 kB\n'
  assert.equal(S.memFree({ os, platform: 'linux', readFile: () => meminfo }), 0.5)
  assert.equal(S.memFree({ os, platform: 'linux', readFile: () => { throw new Error('no') } }), 0.05, 'sin /proc/meminfo, la libre')
  assert.equal(S.memFree({ os, platform: 'linux', readFile: () => 'basura' }), 0.05)
  assert.equal(S.memFree({ os, platform: 'win32' }), 0.05)
  assert.equal(S.memFree({ os: { ...os, totalmem: () => 0 }, platform: 'win32' }), null)
})
