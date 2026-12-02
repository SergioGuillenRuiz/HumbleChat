// Calidad según los recursos del equipo (lógica pura: sin sistema ni pantalla, para poder probarla).
//
// La aplicación mide lo holgado que va el ordenador (procesador, memoria y fluidez de la propia interfaz) y decide un NIVEL de 0 a 3:
//   3 = todo lo que permiten tus ajustes (el de siempre) · 2 = algo menos · 1 = bastante menos · 0 = lo mínimo.
// Solo BAJA de lo que tú elegiste (modo de pantalla, cámara) y nunca lo sube por encima: «sube» al volver a ir holgado.
// Bajar es rápido (unos segundos de sistema ahogado) y subir es lento y con pruebas, y si al subir vuelve a ahogarse se castiga ese nivel
// un rato (cada vez más largo), para no estar oscilando. Nada de esto toca la voz: es barata y lo último que debe empeorar.

export const PERF = {
  max: 3,
  hot: 0.88, // carga a partir de la cual se considera ahogado
  cool: 0.6, // por debajo de esta carga hay holgura para subir
  downAfterMs: 6000, // ahogado este tiempo seguido → baja un nivel
  downEveryMs: 6000, // y, si sigue ahogado, otro nivel cada tanto
  upAfterMs: 45000, // holgado este tiempo seguido → sube un nivel
  upEveryMs: 45000,
  banMs: 180000, // castigo al nivel que no aguantó justo tras subir (se duplica si insiste, hasta banMaxMs)
  banMaxMs: 900000,
  justUpMs: 90000 // «justo tras subir» = ahogarse en este tiempo
}

/**
 * Carga del equipo de 0 a 1 (la peor de las señales).
 * @param {{cpu?:number|null, memFree?:number|null, lagMs?:number|null}} s
 *   cpu: uso del procesador de todo el sistema (0..1); memFree: fracción de memoria libre (0..1); lagMs: retraso de la interfaz (ms)
 */
export function loadOf(s) {
  const cpu = Number.isFinite(s.cpu) ? Math.min(1, Math.max(0, s.cpu)) : 0
  const mem = Number.isFinite(s.memFree) ? (s.memFree < 0.06 ? 0.95 : s.memFree < 0.12 ? 0.8 : 0) : 0
  const lag = Number.isFinite(s.lagMs) ? (s.lagMs >= 250 ? 0.95 : s.lagMs >= 120 ? 0.8 : 0) : 0
  return Math.max(cpu, mem, lag)
}

export const perfInit = () => ({ tier: PERF.max, hotSince: null, coolSince: null, lastChange: -Infinity, lastUp: -Infinity, banTier: -1, banUntil: 0, flaps: 0 })

/**
 * Un paso (cada ~2 s). Devuelve el estado nuevo (no muta el anterior).
 * @param {ReturnType<typeof perfInit>} st
 * @param {{cpu?:number|null, memFree?:number|null, lagMs?:number|null}} s
 * @param {number} now ms
 * @param {Partial<typeof PERF>} [o] tiempos (las pruebas los acortan)
 */
export function perfStep(st, s, now, o = {}) {
  const C = { ...PERF, ...o }
  const load = loadOf(s)
  let { tier, hotSince, coolSince, lastChange, lastUp, banTier, banUntil, flaps } = st
  if (banTier >= 0 && now >= banUntil) banTier = -1
  if (flaps && now - lastUp > 6 * C.banMs) flaps = 0
  if (load >= C.hot) {
    coolSince = null
    hotSince ??= now
    if (now - hotSince >= C.downAfterMs && now - lastChange >= C.downEveryMs && tier > 0) {
      // ¿Acabo de subir a este nivel y ya no aguanta? Se castiga: no se vuelve a subir a él durante un rato (más largo si insiste)
      if (now - lastUp < C.justUpMs) {
        flaps += 1
        banTier = tier
        banUntil = now + Math.min(C.banMaxMs, C.banMs * 2 ** (flaps - 1))
      }
      tier -= 1
      lastChange = now
      hotSince = now
    }
  } else if (load < C.cool) {
    hotSince = null
    coolSince ??= now
    if (tier < C.max && tier + 1 !== banTier && now - coolSince >= C.upAfterMs && now - lastChange >= C.upEveryMs) {
      tier += 1
      lastChange = now
      lastUp = now
      coolSince = now
    }
  } else { // en medio: ni se baja ni se sube, y se vuelve a empezar a contar
    hotSince = null
    coolSince = null
  }
  return { tier, hotSince, coolSince, lastChange, lastUp, banTier, banUntil, flaps }
}

/** Cuántos peldaños MÁS ABAJO de lo que decida el enlace se manda la pantalla en este nivel. */
export const rungOffset = (tier) => Math.max(0, Math.min(PERF.max, PERF.max - tier))

/** Cámara en este nivel: multiplicador de la reducción de resolución e imágenes por segundo (720p30 en el nivel 3). */
export function camQuality(tier) {
  return [{ scale: 3, fps: 15 }, { scale: 2, fps: 20 }, { scale: 1.5, fps: 24 }, { scale: 1, fps: 30 }][Math.max(0, Math.min(PERF.max, tier))]
}

/** ¿Quitar adornos de la interfaz (animaciones, desenfoques, sombras)? */
export const liteUi = (tier) => tier <= 2

/** Texto corto para Diagnóstico. */
export function perfLabel(tier) {
  return ['mínima', 'baja', 'reducida', 'completa'][Math.max(0, Math.min(PERF.max, tier))]
}
