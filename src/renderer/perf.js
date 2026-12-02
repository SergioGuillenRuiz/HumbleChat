// Calidad automática según los recursos del equipo. La decisión está en perflogic.js (pura y probada); aquí solo se mide y se aplica:
//  · cada 2 s se pregunta al proceso principal cuánto procesador y memoria usa el sistema (nada sale del equipo) y se mide el retraso de la
//    propia interfaz;
//  · el nivel resultante (state.perfTier, 0..3) lo usa voice.js para mandar menos calidad de pantalla y cámara cuando el equipo va justo, y
//    aquí se quitan animaciones y desenfoques (clase `perf-lite` en <html>);
//  · se puede apagar en Ajustes → Aplicación (state.settings.perfAuto): entonces siempre es 3, como antes.
import { store } from './util.js'
import { state, bus } from './state.js'
import { PERF, perfInit, perfStep, liteUi } from './perflogic.js'

const dbg = () => (store('dbg') || {}).perf || {} // solo pruebas: { tickMs, fake: {cpu, memFree, lagMs}, downAfterMs, upAfterMs, … }

let st = perfInit()
let lastBeat = performance.now()
let lags = [] // retraso de los últimos latidos de la interfaz
let timer = null

export function startPerf() {
  // La interfaz late cada 0,5 s; si tarda mucho más, la propia aplicación va ahogada. Oculta o minimizada el navegador frena los
  // temporizadores a propósito: eso no cuenta.
  setInterval(() => {
    const now = performance.now()
    if (!document.hidden) { lags.push(Math.max(0, now - lastBeat - 500)); if (lags.length > 6) lags.shift() } else lags = []
    lastBeat = now
  }, 500)
  clearTimeout(timer)
  const loop = async () => { try { await tick() } catch {} finally { timer = setTimeout(loop, dbg().tickMs || 2000) } }
  loop()
}

function apply(tier) {
  const root = document.documentElement
  root.classList.toggle('perf-lite', liteUi(tier))
  root.classList.toggle('perf-min', tier <= 1)
  if (state.perfTier !== tier) { state.perfTier = tier; bus.emit('perf', tier) }
}

async function tick() {
  if (state.settings?.perfAuto === false) { // apagado: todo como antes
    if (st.tier !== PERF.max || state.perfTier !== PERF.max) { st = perfInit(); apply(PERF.max) }
    return
  }
  const d = dbg()
  const sys = d.fake || (await window.humble.perfSample().catch(() => null))
  if (!sys) return
  const lagMs = d.fake?.lagMs ?? (lags.length ? Math.max(...lags) : null)
  const times = {}
  for (const k of ['downAfterMs', 'downEveryMs', 'upAfterMs', 'upEveryMs', 'banMs']) if (d[k]) times[k] = d[k]
  st = perfStep(st, { cpu: sys.cpu, memFree: sys.memFree, lagMs }, Date.now(), times)
  state.perfInfo = { cpu: sys.cpu, memFree: sys.memFree, lagMs }
  apply(st.tier)
}
