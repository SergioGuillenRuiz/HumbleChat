// Calidad adaptativa de la voz y de la pantalla (lógica pura: sin WebRTC ni pantalla, para poder probarla).
//
// Principio: NADIE debe sufrir cortes. En una llamada en malla cada amigo tiene su propio enlace y su propio codificador, así que la calidad
// se ajusta POR ENLACE: si la conexión de una persona va mal (pérdidas, retardo o variación de retardo), a ELLA se le manda menos calidad;
// al resto, la que su conexión aguante. Bajar es rápido y subir es lento y con pruebas (histéresis), para no oscilar.
//
//   · voz:   Opus de 16 a 128 kbps (empieza en 64) según el enlace.
//   · audio de pantalla (estéreo): más alto según el modo (Cine hasta 256 kbps).
//   · amortiguador del receptor (jitterBufferTarget): se agranda solo cuando el enlace tiembla, y se vuelve a bajar con calma.
//   · pantalla: una escalera de «peldaños» (resolución · imágenes por segundo · bitrate) por modo; se sube y baja según la CPU, las
//     pérdidas y el ancho de banda disponible, y se recuerda dónde empezó a fallar para no insistir.

// ─────────────────────────────── modos de pantalla ───────────────────────────────

/**
 * Los tres modos de compartir pantalla.
 * `cap`: lo máximo que se pide a la captura. `bpp`: bits por píxel y por imagen (calidad objetivo). `maxBps`: techo del modo.
 */
/**
 * Cuánto se espera para volver a subir de peldaño (ms). `okMs`: tiempo seguido yendo bien; `afterDownMs`: tras bajar; `upCooldownMs`: entre dos
 * subidas; `ceilMs`: castigo al peldaño que falló justo tras subir (se duplica si insiste en fallar, hasta `ceilMaxMs`); `jumpHeadroom`: con tanto
 * ancho de banda de sobra (veces lo que pide el peldaño de dos más arriba) se suben dos peldaños de golpe.
 */
export const RETRY_DEFAULT = { okMs: 20000, afterDownMs: 30000, upCooldownMs: 20000, ceilMs: 120000, ceilMaxMs: 120000, jumpHeadroom: null }
export const RETRY_AGILE = { okMs: 7000, afterDownMs: 9000, upCooldownMs: 7000, ceilMs: 25000, ceilMaxMs: 120000, jumpHeadroom: 2.5 }

export const MODES = {
  fluid: {
    id: 'fluid', label: 'Fluida', detail: '1080p · 60 fps · para juegos', hint: 'motion', codecs: ['video/VP8'],
    cap: { w: 1920, h: 1080, fps: 60 }, bpp: 0.07, maxBps: 8_000_000, minFps: 30,
    audio: { tiers: [48, 64, 96, 128], start: 2 },
    // Se prioriza mantener los 60 fps: primero baja la resolución
    rungs: [[1080, 60], [900, 60], [720, 60], [540, 60], [720, 30], [540, 30], [360, 30]],
    jitterMs: 0
  },
  optimal: {
    id: 'optimal', label: 'Óptima', detail: 'La mejor imagen que aguante tu equipo y tu red, sin tirones', hint: '', codecs: ['video/VP9', 'video/VP8'],
    cap: { w: 2560, h: 1440, fps: 60 }, bpp: 0.06, maxBps: 16_000_000, minFps: 24,
    audio: { tiers: [48, 64, 96, 128, 192], start: 3 },
    rungs: [[1440, 60], [1440, 30], [1080, 60], [1080, 30], [900, 30], [720, 60], [720, 30], [540, 30], [360, 30]],
    retry: RETRY_AGILE, // la Óptima reintenta pronto: busca siempre la mejor imagen que aguante
    jitterMs: 120
  },
  cinema: {
    // Calidad de plataforma de streaming (1080p a ~5 Mbps y estéreo de 128 kbps), no más: lo que importa aquí es la ESTABILIDAD
    id: 'cinema', label: 'Cine', detail: 'Calidad de plataforma de streaming y audio estéreo · películas y series', hint: 'motion', codecs: ['video/VP9', 'video/VP8'],
    cap: { w: 1920, h: 1080, fps: 30 }, bpp: 0.08, maxBps: 6_000_000, minFps: 24,
    audio: { tiers: [96, 128, 160], start: 1 },
    // Nunca por debajo de 24 imágenes por segundo (cadencia del cine): si falta ancho de banda, baja la resolución
    rungs: [[1080, 30], [1080, 24], [900, 24], [720, 30], [720, 24], [540, 24]],
    jitterMs: 400 // no es interactivo: se prefiere un amortiguador grande a un tirón
  }
}

/** Una preferencia guardada (o de una versión anterior, como «sharp») → un modo válido. */
export const modeOf = (id) => MODES[id] || MODES.optimal

// ─────────────────────────────── juicio de un enlace ───────────────────────────────

/**
 * ¿Cómo va el enlace? `bad` (hay que bajar), `warn` (no subir), `good` o `great` (se puede subir).
 * @param {{loss?:number, rtt?:number, jitter?:number}} s  pérdida (0..1), RTT y jitter en ms
 */
export function judge(s) {
  const loss = s.loss ?? 0
  const rtt = s.rtt ?? 0
  const jit = s.jitter ?? 0
  if (loss >= 0.04 || rtt >= 450 || jit >= 45) return 'bad'
  if (loss >= 0.015 || rtt >= 280 || jit >= 25) return 'warn'
  if (loss < 0.005 && rtt < 150 && jit < 15) return 'great'
  return 'good'
}

export const ADAPT = {
  downCooldownMs: 2500, // entre dos bajadas
  upAfterMs: 12000, // el enlace tiene que ir bien este tiempo seguido para subir
  upCooldownMs: 12000,
  afterDownMs: 25000 // tras bajar no se vuelve a subir en este tiempo
}

// ─────────────────────────────── audio ───────────────────────────────

/** Escaleras de bitrate de Opus en kbps, y por dónde se empieza. */
export const VOICE = { tiers: [16, 24, 32, 48, 64, 96, 128], start: 4, comfort: 4 }

/** Estado inicial de un enlace de audio. `ladder`: { tiers, start }. */
export const audioInit = (ladder = VOICE, now = 0) => ({ i: ladder.start, goodSince: null, lastDown: -Infinity, lastUp: now, ladder })

/**
 * Un paso del controlador de audio de UN enlace. Devuelve el estado nuevo (no muta el anterior).
 * Bajar: rápido (cada 2,5 s como mucho; dos peldaños si el enlace va muy mal). Subir: solo tras 12 s seguidos de enlace bueno, un peldaño
 * cada vez, sin pasar de lo cómodo si el enlace es solo «bueno» (hace falta «excelente» para llegar arriba) y con margen de ancho de banda.
 * @param {ReturnType<typeof audioInit>} st
 * @param {{loss?:number, rtt?:number, jitter?:number, avail?:number|null}} s
 */
export function audioStep(st, s, now) {
  const { tiers } = st.ladder
  const v = judge(s)
  let { i, goodSince, lastDown, lastUp } = st
  if (v === 'bad') {
    goodSince = null
    if (now - lastDown >= ADAPT.downCooldownMs && i > 0) {
      const severe = (s.loss ?? 0) >= 0.1 || (s.rtt ?? 0) >= 800
      i = Math.max(0, i - (severe ? 2 : 1))
      lastDown = now
    }
  } else if (v === 'warn') {
    goodSince = null
  } else {
    goodSince ??= now
    const comfort = Math.min(st.ladder.comfort ?? st.ladder.start, tiers.length - 1)
    const room = v === 'great' ? i < tiers.length - 1 : i < comfort
    const headroom = s.avail == null || s.avail >= tiers[Math.min(i + 1, tiers.length - 1)] * 1000 * 8
    if (room && headroom && now - goodSince >= ADAPT.upAfterMs && now - lastUp >= ADAPT.upCooldownMs && now - lastDown >= ADAPT.afterDownMs) {
      i += 1
      lastUp = now
      goodSince = now
    }
  }
  return { ...st, i, goodSince, lastDown, lastUp }
}

export const audioKbps = (st) => st.ladder.tiers[st.i]

/** Cómo se llama la calidad en palabras. */
export function audioLabel(kbps) {
  if (kbps <= 24) return 'ahorro'
  if (kbps <= 48) return 'estándar'
  if (kbps <= 64) return 'buena'
  if (kbps <= 128) return 'alta'
  return 'máxima'
}

/** Escalera de audio de la pantalla compartida (estéreo) de un modo. */
export const screenAudioLadder = (mode) => ({ tiers: mode.audio.tiers, start: mode.audio.start, comfort: mode.audio.start })

// ─────────────────────────────── amortiguador del receptor ───────────────────────────────

export const jitterInit = () => ({ target: 0, calmSince: null })

/**
 * Cuánto amortiguador (ms) pedir al receptor. Sube enseguida si el enlace tiembla y baja solo tras 15 s de calma. `floor`: mínimo del modo
 * (en Cine, 400 ms). 0 = que decida el navegador.
 * @param {{loss?:number, jitter?:number}} s
 */
export function jitterStep(st, s, now, floor = 0) {
  const jit = s.jitter ?? 0
  const loss = s.loss ?? 0
  const need = Math.max(floor, jit >= 50 || loss >= 0.05 ? 250 : jit >= 30 || loss >= 0.02 ? 150 : jit >= 18 ? 80 : 0)
  if (need > st.target) return { target: need, calmSince: null }
  if (need < st.target) {
    const calmSince = st.calmSince ?? now
    return now - calmSince >= 15000 ? { target: need, calmSince: null } : { target: st.target, calmSince }
  }
  return { target: st.target, calmSince: null }
}

// ─────────────────────────────── pantalla ───────────────────────────────

/**
 * La escalera de peldaños de un modo para una captura de `src` (w, h, fps), del mejor al peor. Cada peldaño: altura, imágenes por segundo,
 * factor de reducción respecto a la captura, bitrate y nombre. Los bitrates son estrictamente decrecientes.
 * @param {{w:number,h:number,fps?:number}} src
 */
export function ladder(mode, src) {
  const srcH = Math.max(1, src.h)
  const srcW = Math.max(1, src.w || Math.round((srcH * 16) / 9))
  const srcFps = src.fps && src.fps > 0 ? src.fps : mode.cap.fps
  let list = mode.rungs.filter(([h, fps]) => h <= srcH * 1.02 && fps <= srcFps + 2)
  if (!list.length) list = [[srcH, Math.min(srcFps, mode.cap.fps)]] // una ventana pequeña: el único peldaño es ella misma
  // Si la captura es más pequeña que el primer peldaño (p. ej. 900 de alto), la propia captura es el mejor peldaño
  if (list[0][0] < srcH * 0.97 && srcH <= mode.cap.h) list.unshift([srcH, Math.min(srcFps, list[0][1])])
  const out = []
  let prev = Infinity
  for (const [h, fps] of list) {
    const w = Math.round((h * srcW) / srcH)
    const bps = Math.round(Math.min(mode.maxBps, Math.max(300_000, mode.bpp * w * h * fps)) / 10_000) * 10_000
    if (bps >= prev) continue
    prev = bps
    out.push({ h, w, fps: Math.min(fps, Math.round(srcFps) + 2), scale: Math.max(1, +(srcH / h).toFixed(3)), bps, label: `${h}p${fps}` })
  }
  return out
}

/**
 * Por qué peldaño empezar. Los modos «Óptima» y «Cine» arrancan en 1080p y suben si el equipo y la red aguantan; «Fluida» arranca arriba.
 * Con varios espectadores (cada uno es otro codificador) se empieza más abajo.
 */
export function startRung(mode, rungs, viewers = 1) {
  let i = mode.id === 'fluid' ? 0 : Math.max(0, rungs.findIndex((r) => r.h <= 1080))
  if (i < 0) i = 0
  i += Math.floor(Math.max(0, viewers - 1) / 2)
  return Math.min(i, rungs.length - 1)
}

export const videoInit = (i = 0, now = 0) => ({ i, pressure: 0, okSince: null, lastDown: -Infinity, lastUp: now, ceil: null, ceilUntil: 0, flaps: 0, lastFlap: -Infinity })

/**
 * Un paso del controlador de pantalla de UN enlace.
 * @param {ReturnType<typeof videoInit>} st
 * @param {Array} rungs  la escalera (ladder())
 * @param {{limit?:string, fps?:number, loss?:number, rtt?:number, encMs?:number, avail?:number|null}} s
 * @param {typeof RETRY_DEFAULT} [retry]  tiempos de espera para volver a subir (los del modo)
 *        limit: razón de limitación del codificador (none|cpu|bandwidth|other); encMs: ms de CPU por imagen codificada; fps: imágenes por segundo reales
 */
export function videoStep(st, rungs, s, now, retry = RETRY_DEFAULT) {
  const last = rungs.length - 1
  const cur = rungs[Math.min(st.i, last)]
  const frameMs = 1000 / Math.max(1, cur.fps)
  const cpu = s.limit === 'cpu' || (s.encMs != null && s.encMs > 0.85 * frameMs)
  const bw = s.limit === 'bandwidth' || (s.loss ?? 0) >= 0.05 || (s.avail != null && s.avail < 0.85 * cur.bps)
  const severe = (s.loss ?? 0) >= 0.12 || (s.avail != null && s.avail < 0.6 * cur.bps)
  let { i, pressure, okSince, lastDown, lastUp, ceil, ceilUntil, flaps, lastFlap } = st
  if (ceil != null && now >= ceilUntil) ceil = null
  if (flaps && now - lastFlap > 300000) flaps = 0 // cinco minutos sin fallar: se olvida la insistencia
  if (cpu || bw) {
    okSince = null
    pressure += 1
    if ((pressure >= 2 || severe) && now - lastDown >= 4000 && i < last) {
      // ¿Acabo de subir a un peldaño y ya falla? No se vuelve a subir hasta aquí durante un rato (más largo si insiste en fallar)
      if (now - lastUp < 90000) {
        flaps += 1
        lastFlap = now
        ceil = Math.min(last, i)
        ceilUntil = now + Math.min(retry.ceilMaxMs, retry.ceilMs * 2 ** (flaps - 1))
      }
      i = Math.min(last, i + (severe ? 2 : 1))
      lastDown = now
      pressure = 0
    }
  } else {
    pressure = 0
    const healthy = (s.loss ?? 0) < 0.01 && (s.rtt ?? 0) < 250 && (s.fps == null || s.fps >= 0.9 * cur.fps) && (s.encMs == null || s.encMs < 0.6 * frameMs)
    if (!healthy) okSince = null
    else {
      okSince ??= now
      const next = rungs[i - 1]
      const headroom = !next || s.avail == null || s.avail >= 1.5 * next.bps
      const allowed = ceil == null || i - 1 > ceil // `ceil` es el peldaño que no aguantó: no se vuelve a él mientras dure el castigo
      if (next && headroom && allowed && now - okSince >= retry.okMs && now - lastDown >= retry.afterDownMs && now - lastUp >= retry.upCooldownMs) {
        // Con mucho ancho de banda de sobra se salta un peldaño más, para recuperarse antes de una bajada pasajera
        const far = rungs[i - 2]
        const jump = !!far && retry.jumpHeadroom != null && s.avail != null && s.avail >= retry.jumpHeadroom * far.bps && (ceil == null || i - 2 > ceil)
        i -= jump ? 2 : 1
        lastUp = now
        okSince = now
      }
    }
  }
  return { ...st, i, pressure, okSince, lastDown, lastUp, ceil, ceilUntil, flaps, lastFlap }
}

/** Tras cambiar la escalera (la ventana cambió de tamaño), se busca el peldaño más parecido en bitrate. */
export function remapRung(oldRung, rungs) {
  if (!oldRung) return 0
  let best = 0
  for (let k = 0; k < rungs.length; k++) if (Math.abs(rungs[k].bps - oldRung.bps) < Math.abs(rungs[best].bps - oldRung.bps)) best = k
  return best
}
