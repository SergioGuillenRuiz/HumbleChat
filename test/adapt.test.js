'use strict'
// Calidad adaptativa (qualitylogic.js): la voz y la pantalla se ajustan POR ENLACE para que nadie sufra cortes.
const test = require('node:test')
const assert = require('node:assert/strict')

const Q = () => import('../src/renderer/qualitylogic.js')
const GOOD = { loss: 0.001, rtt: 40, jitter: 4 }
const OK = { loss: 0.008, rtt: 120, jitter: 12 } // «bueno», no «excelente»
const WARN = { loss: 0.02, rtt: 100, jitter: 10 }
const BAD = { loss: 0.06, rtt: 100, jitter: 10 }

test('judge: bad, warn, good y great según pérdida, retardo y variación', async () => {
  const { judge } = await Q()
  assert.equal(judge(GOOD), 'great')
  assert.equal(judge(OK), 'good')
  assert.equal(judge(WARN), 'warn')
  assert.equal(judge(BAD), 'bad')
  assert.equal(judge({ loss: 0, rtt: 500, jitter: 0 }), 'bad', 'mucho retardo')
  assert.equal(judge({ loss: 0, rtt: 0, jitter: 50 }), 'bad', 'mucha variación')
  assert.equal(judge({}), 'great', 'sin datos no se asusta')
})

test('audio: empieza en 64 kbps y baja deprisa cuando el enlace va mal, pero sin dar bandazos', async () => {
  const { audioInit, audioStep, audioKbps } = await Q()
  let st = audioInit(undefined, 0)
  assert.equal(audioKbps(st), 64)
  st = audioStep(st, BAD, 1000)
  assert.equal(audioKbps(st), 48, 'baja un peldaño enseguida')
  st = audioStep(st, BAD, 2000)
  assert.equal(audioKbps(st), 48, 'no baja otra vez dentro del enfriamiento (2,5 s)')
  st = audioStep(st, BAD, 3600)
  assert.equal(audioKbps(st), 32)
  st = audioStep(st, { loss: 0.2, rtt: 300, jitter: 10 }, 7000)
  assert.equal(audioKbps(st), 16, 'con pérdidas muy graves baja dos peldaños')
  for (let t = 10000; t < 40000; t += 3000) st = audioStep(st, { loss: 0.3, rtt: 900, jitter: 80 }, t)
  assert.equal(audioKbps(st), 16, 'nunca por debajo del mínimo')
})

test('audio: sube despacio, solo tras 12 s de enlace bueno, y no vuelve a subir justo después de haber bajado', async () => {
  const { audioInit, audioStep, audioKbps } = await Q()
  let st = audioInit(undefined, 0)
  st = audioStep(st, BAD, 1000) // 48
  for (let t = 2000; t < 26000; t += 2000) st = audioStep(st, GOOD, t)
  assert.equal(audioKbps(st), 48, 'tras bajar, 25 s sin subir')
  st = audioStep(st, GOOD, 27000)
  assert.equal(audioKbps(st), 64, 'después de esa espera y 12 s buenos, sube un peldaño')
  st = audioStep(st, GOOD, 28000)
  assert.equal(audioKbps(st), 64, 'y no otro de golpe')
})

test('audio: con un enlace solo «bueno» no pasa de lo cómodo; con uno «excelente» llega arriba', async () => {
  const { audioInit, audioStep, audioKbps } = await Q()
  let st = audioInit(undefined, 0)
  for (let t = 2000; t < 200000; t += 2000) st = audioStep(st, OK, t)
  assert.equal(audioKbps(st), 64, 'bueno: se queda en lo cómodo (64)')
  for (let t = 200000; t < 400000; t += 2000) st = audioStep(st, GOOD, t)
  assert.equal(audioKbps(st), 128, 'excelente: sube hasta el techo de la voz (128)')
})

test('audio: un enlace dudoso (aviso) no sube ni baja; sin ancho de banda de sobra no sube', async () => {
  const { audioInit, audioStep, audioKbps } = await Q()
  let st = audioInit(undefined, 0)
  for (let t = 2000; t < 100000; t += 2000) st = audioStep(st, WARN, t)
  assert.equal(audioKbps(st), 64)
  st = audioInit(undefined, 0)
  for (let t = 2000; t < 100000; t += 2000) st = audioStep(st, { ...GOOD, avail: 200_000 }, t) // 96 kbps ×8 = 768 kbps necesarios
  assert.equal(audioKbps(st), 64, 'sin margen en el ancho de banda no sube')
})

test('audio de pantalla: el estéreo tiene sus propios escalones según el modo', async () => {
  const { MODES, screenAudioLadder, audioInit, audioStep, audioKbps } = await Q()
  assert.equal(audioKbps(audioInit(screenAudioLadder(MODES.fluid))), 96)
  assert.equal(audioKbps(audioInit(screenAudioLadder(MODES.cinema))), 128, 'el cine empieza en estéreo de 128 kbps (como las plataformas de streaming)')
  assert.equal(MODES.cinema.audio.tiers.at(-1), 160, 'y no pasa de 160 kbps')
  let st = audioInit(screenAudioLadder(MODES.cinema), 0)
  st = audioStep(st, BAD, 1000)
  assert.equal(audioKbps(st), 96, 'baja igual que la voz si el enlace falla')
  for (let t = 3000; t < 300000; t += 2000) st = audioStep(st, GOOD, t)
  assert.equal(audioKbps(st), 160)
})

test('audioLabel da nombre a cada calidad', async () => {
  const { audioLabel } = await Q()
  assert.deepEqual([16, 32, 64, 96, 256].map(audioLabel), ['ahorro', 'estándar', 'buena', 'alta', 'máxima'])
})

test('amortiguador del receptor: sube enseguida si el enlace tiembla y baja solo tras 15 s de calma', async () => {
  const { jitterInit, jitterStep } = await Q()
  let st = jitterInit()
  st = jitterStep(st, { jitter: 5, loss: 0 }, 0)
  assert.equal(st.target, 0)
  st = jitterStep(st, { jitter: 35, loss: 0 }, 1000)
  assert.equal(st.target, 150)
  st = jitterStep(st, { jitter: 60, loss: 0 }, 2000)
  assert.equal(st.target, 250)
  st = jitterStep(st, { jitter: 5, loss: 0 }, 3000)
  assert.equal(st.target, 250, 'aún no baja')
  st = jitterStep(st, { jitter: 5, loss: 0 }, 17000)
  assert.equal(st.target, 250, '14 s de calma no bastan')
  st = jitterStep(st, { jitter: 5, loss: 0 }, 18500)
  assert.equal(st.target, 0, 'tras 15 s de calma, baja')
  assert.equal(jitterStep(jitterInit(), { jitter: 1, loss: 0 }, 0, 400).target, 400, 'el suelo del modo (Cine) se respeta')
})

test('escalera de vídeo: bitrates decrecientes, nunca por debajo del suelo de fps y ajustada a la captura', async () => {
  const { MODES, ladder } = await Q()
  for (const mode of Object.values(MODES)) {
    for (const src of [{ w: 1920, h: 1080, fps: 60 }, { w: 2560, h: 1440, fps: 60 }, { w: 3840, h: 2160, fps: 30 }, { w: 1280, h: 720, fps: 30 }, { w: 800, h: 600, fps: 30 }]) {
      const r = ladder(mode, src)
      assert.ok(r.length >= 1, `${mode.id} ${src.h}p tiene al menos un peldaño`)
      for (let k = 1; k < r.length; k++) assert.ok(r[k].bps < r[k - 1].bps, `${mode.id} ${src.h}p: bitrates estrictamente decrecientes`)
      for (const x of r) { assert.ok(x.scale >= 1 && x.h <= src.h * 1.02 && x.bps <= mode.maxBps && x.bps >= 300_000) }
    }
  }
  const f = ladder(MODES.fluid, { w: 1920, h: 1080, fps: 60 })
  assert.deepEqual([f[0].h, f[0].fps, f[0].bps], [1080, 60, 8_000_000])
  assert.ok(f.slice(0, 4).every((x) => x.fps === 60), 'la Fluida mantiene los 60 fps y baja primero la resolución')
  const o = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  assert.deepEqual([o[0].h, o[0].fps], [1440, 60])
  const c = ladder(MODES.cinema, { w: 3840, h: 2160, fps: 30 })
  assert.deepEqual([c[0].h, c[0].fps], [1080, 30], 'el Cine no pasa de 1080p: la calidad de una plataforma de streaming')
  assert.ok(c.every((x) => x.fps >= 24), 'el Cine nunca baja de 24 imágenes por segundo')
  assert.ok(c[0].bps >= 4_500_000 && c[0].bps <= 6_000_000, `1080p30 a unos 5 Mbps (${c[0].bps})`)
  assert.ok(MODES.cinema.maxBps <= 6_000_000)
  const small = ladder(MODES.optimal, { w: 800, h: 600, fps: 30 })
  assert.equal(small[0].h, 600, 'una ventana pequeña es su propio mejor peldaño')
  assert.equal(small[0].scale, 1)
  const odd = ladder(MODES.optimal, { w: 1920, h: 1200, fps: 60 })
  assert.equal(odd[0].h, 1200, 'una captura de 1200 de alto empieza por ella misma')
})

test('peldaño de salida: la Fluida arriba, Óptima y Cine en 1080p, y más abajo con varios espectadores', async () => {
  const { MODES, ladder, startRung } = await Q()
  const f = ladder(MODES.fluid, { w: 1920, h: 1080, fps: 60 })
  assert.equal(startRung(MODES.fluid, f), 0)
  const o = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  assert.ok(o[startRung(MODES.optimal, o)].h <= 1080)
  const c = ladder(MODES.cinema, { w: 1920, h: 1080, fps: 30 })
  assert.ok(c[startRung(MODES.cinema, c)].h <= 1080)
  assert.equal(startRung(MODES.fluid, f, 1), 0)
  assert.equal(startRung(MODES.fluid, f, 3), 1)
  assert.equal(startRung(MODES.fluid, f, 5), 2)
  assert.equal(startRung(MODES.fluid, f, 99), f.length - 1, 'no se sale de la escalera')
})

test('pantalla: si la CPU o la red aprietan, baja; con calma, sube; y no insiste donde ya falló', async () => {
  const { MODES, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const top = r.findIndex((x) => x.h <= 1080)
  let st = videoInit(top, 0)
  const cpu = { limit: 'cpu', fps: 20 }
  st = videoStep(st, r, cpu, 1000)
  assert.equal(st.i, top, 'una sola muestra mala no basta (4 s de presión)')
  st = videoStep(st, r, cpu, 3000)
  assert.equal(st.i, top + 1, 'a la segunda baja un peldaño')
  st = videoStep(st, r, cpu, 3500)
  st = videoStep(st, r, cpu, 4000)
  assert.equal(st.i, top + 1, 'enfriamiento entre bajadas')
  // muy mal: dos peldaños de golpe
  const sev = videoStep({ ...videoInit(top, 0) }, r, { limit: 'bandwidth', loss: 0.2, fps: 10 }, 10000)
  assert.equal(sev.i, top + 2)
  // con calma tarda en subir y exige margen de ancho de banda
  let q = videoInit(top + 2, 0)
  for (let t = 1000; t < 19000; t += 1000) q = videoStep(q, r, { limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 30, encMs: 3 }, t)
  assert.equal(q.i, top + 2, 'antes de 20 s no sube')
  q = videoStep(q, r, { limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 30, encMs: 3, avail: r[q.i - 1].bps }, 31000)
  assert.equal(q.i, top + 2, 'sin margen de ancho de banda no sube')
  q = videoStep(q, r, { limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 30, encMs: 3, avail: r[q.i - 1].bps * 2 }, 32000)
  assert.equal(q.i, top + 1, 'con calma y margen, sube un peldaño')
})

test('pantalla: si sube y enseguida falla, no vuelve a subir hasta ahí durante un rato', async () => {
  const { MODES, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const good = (q, extra = {}) => ({ limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 30, encMs: 3, ...extra })
  let st = videoInit(4, 0)
  let t = 0
  for (; t < 21000; t += 1000) st = videoStep(st, r, good(st), t) // sube de 4 a 3
  assert.equal(st.i, 3)
  st = videoStep(st, r, { limit: 'cpu', fps: 15 }, t += 1000)
  st = videoStep(st, r, { limit: 'cpu', fps: 15 }, t += 1000)
  assert.equal(st.i, 4, 'falló justo después de subir: vuelve a bajar')
  assert.equal(st.ceil, 3, 'y recuerda que el 3 no lo aguanta')
  for (let k = 0; k < 90; k++) { t += 1000; st = videoStep(st, r, good(st), t) }
  assert.equal(st.i, 4, 'durante dos minutos no insiste (aunque vaya bien)')
  const hasta = st.ceilUntil
  while (st.i === 4 && t < hasta + 60000) { t += 1000; st = videoStep(st, r, good(st), t) }
  assert.equal(st.i, 3, 'pasado el castigo, lo vuelve a probar')
  assert.ok(t >= hasta, 'y no antes de que termine')
})

test('pantalla: en el último peldaño se queda, y la CPU justa (tiempo de codificación) también cuenta como presión', async () => {
  const { MODES, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.cinema, { w: 1920, h: 1080, fps: 30 })
  let st = videoInit(r.length - 1, 0)
  for (let t = 1000; t < 30000; t += 1000) st = videoStep(st, r, { limit: 'cpu', fps: 5 }, t)
  assert.equal(st.i, r.length - 1)
  const slow = videoStep(videoStep(videoInit(0, 0), r, { limit: 'none', fps: 30, encMs: 30 }, 1000), r, { limit: 'none', fps: 30, encMs: 30 }, 3000)
  assert.equal(slow.i, 1, 'tardar 30 ms por imagen a 30 fps (33 ms) es ir justo: baja antes de que haya tirones')
})

test('remapRung busca el peldaño más parecido cuando cambia el tamaño de la captura', async () => {
  const { MODES, ladder, remapRung } = await Q()
  const a = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const b = ladder(MODES.optimal, { w: 1920, h: 1080, fps: 60 })
  const i = remapRung(a[3], b)
  assert.ok(Math.abs(b[i].bps - a[3].bps) <= Math.abs(b[0].bps - a[3].bps))
  assert.equal(remapRung(null, b), 0)
})

test('los modos: Fluida, Óptima y Cine; una preferencia vieja («sharp») cae en Óptima', async () => {
  const { MODES, modeOf } = await Q()
  assert.deepEqual(Object.keys(MODES), ['fluid', 'optimal', 'cinema'])
  assert.deepEqual(Object.values(MODES).map((m) => m.label), ['Fluida', 'Óptima', 'Cine'])
  assert.equal(modeOf('sharp').id, 'optimal')
  assert.equal(modeOf(undefined).id, 'optimal')
  assert.equal(modeOf('cinema').id, 'cinema')
})

test('una caída de la conexión de una persona solo baja SU enlace: el resto sigue arriba', async () => {
  const { audioInit, audioStep, audioKbps } = await Q()
  const enlaces = { ana: audioInit(undefined, 0), beto: audioInit(undefined, 0), carla: audioInit(undefined, 0) }
  for (let t = 1000; t < 60000; t += 2000) {
    enlaces.ana = audioStep(enlaces.ana, GOOD, t)
    enlaces.beto = audioStep(enlaces.beto, t < 20000 ? GOOD : BAD, t) // la conexión de Beto empeora
    enlaces.carla = audioStep(enlaces.carla, GOOD, t)
  }
  assert.ok(audioKbps(enlaces.beto) < 32, 'a Beto se le manda mucho menos')
  assert.ok(audioKbps(enlaces.ana) >= 96 && audioKbps(enlaces.carla) >= 96, 'a los demás se les sigue mandando alta calidad')
})

test('la Óptima reintenta pronto: tras una bajada pasajera recupera la imagen en segundos, no en minutos', async () => {
  const { MODES, RETRY_DEFAULT, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const good = (q, extra = {}) => ({ limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 30, encMs: 3, ...extra })
  const recover = (retry) => {
    let st = videoInit(3, -1e6) // llevaba rato estable en el peldaño 3
    let t = 0
    st = videoStep(st, r, { limit: 'bandwidth', loss: 0.2, fps: 5 }, t += 1000, retry) // bajada brusca y pasajera: 3 → 5
    assert.equal(st.i, 5)
    const t0 = t
    while (st.i > 3 && t < t0 + 200000) { t += 1000; st = videoStep(st, r, good(st), t, retry) }
    return { t: t - t0, i: st.i }
  }
  const agil = recover(MODES.optimal.retry)
  const lento = recover(RETRY_DEFAULT)
  assert.equal(agil.i, 3)
  assert.ok(agil.t <= 25000, `la Óptima recupera en ${agil.t / 1000} s`)
  assert.ok(lento.t >= 50000, `los demás modos conservan su cautela (${lento.t / 1000} s)`)
  assert.equal(MODES.fluid.retry, undefined, 'la Fluida y el Cine no cambian')
  assert.equal(MODES.cinema.retry, undefined)
})

test('Óptima: con mucho ancho de banda de sobra sube dos peldaños de golpe; con poco, de uno en uno', async () => {
  const { MODES, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const base = (q, avail) => ({ limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 20, encMs: 3, avail })
  let st = videoInit(5, 0)
  let t = 0
  for (; t <= 9000; t += 1000) st = videoStep(st, r, base(st, r[3].bps * 3), t, MODES.optimal.retry)
  assert.equal(st.i, 3, 'de 5 a 3 de golpe')
  let q = videoInit(5, 0)
  for (t = 0; t <= 9000; t += 1000) q = videoStep(q, r, base(q, r[3].bps * 1.2), t, MODES.optimal.retry)
  assert.equal(q.i, 4, 'con margen justo, de uno en uno')
})

test('Óptima: si insiste en fallar el castigo del peldaño se duplica (25 s, 50 s, 100 s) y se olvida tras cinco minutos tranquilos', async () => {
  const { MODES, ladder, videoInit, videoStep } = await Q()
  const r = ladder(MODES.optimal, { w: 2560, h: 1440, fps: 60 })
  const retry = MODES.optimal.retry
  const good = (q) => ({ limit: 'none', fps: r[q.i].fps, loss: 0, rtt: 20, encMs: 3 })
  let st = videoInit(4, 0)
  let t = 0
  const subeY_falla = () => {
    while (st.i === 4 && t < 1e7) { t += 1000; st = videoStep(st, r, good(st), t, retry) } // sube a 3
    const subio = t
    st = videoStep(st, r, { limit: 'cpu', fps: 5 }, t += 1000, retry) // y falla enseguida
    st = videoStep(st, r, { limit: 'cpu', fps: 5 }, t += 1000, retry)
    return { subio, castigo: st.ceilUntil - t }
  }
  const a = subeY_falla()
  assert.equal(st.i, 4)
  const c1 = a.castigo
  assert.ok(c1 > 20000 && c1 <= 25000, `primer castigo ~25 s (${c1})`)
  while (st.ceil != null && t < 1e7) { t += 1000; st = videoStep(st, r, good(st), t, retry) }
  const b = subeY_falla()
  assert.ok(b.castigo > 45000 && b.castigo <= 50000, `segundo castigo ~50 s (${b.castigo})`)
  assert.equal(st.flaps, 2)
  t += 400000 // cinco minutos sin fallar
  st = videoStep(st, r, good(st), t, retry)
  assert.equal(st.flaps, 0, 'se olvida la insistencia')
})
