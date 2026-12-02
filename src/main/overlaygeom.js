'use strict'
// Superposición de «quién habla»: la parte PURA del proceso principal (sin Electron): qué se acepta de la interfaz, dónde va la ventana y si
// este sistema puede dibujar encima de otras ventanas. Se prueba en test/overlay.test.js.

const SIZES = Object.freeze({ s: { w: 190, row: 28 }, m: { w: 236, row: 34 }, l: { w: 292, row: 44 } }) // la página (overlay.html) usa los mismos números
const PAD = 6 // relleno alrededor de la lista
const GAP = 4 // entre filas
const MARGIN = 16 // distancia al borde de la pantalla
const CORNERS = ['tl', 'tr', 'bl', 'br']
const MAX_ROWS = 9 // 8 personas y la fila de «+N más»
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const HASH = /^[0-9a-f]{64}$/

/** ¿Se puede dibujar algo siempre encima de otras ventanas? Windows y Linux con X11; en Wayland el sistema no lo permite. */
function supported(env = process.env, platform = process.platform) {
  if (platform === 'win32') return true
  if (platform !== 'linux') return false
  return !(env.XDG_SESSION_TYPE === 'wayland' || !!env.WAYLAND_DISPLAY)
}

/** Nombre de una persona, listo para enseñarlo: sin controles ni marcas de dirección (lo escribe el otro), corto. */
function cleanName(s) {
  const t = String(s ?? '').normalize('NFKC').replace(/[\p{C}\p{Zl}\p{Zp}؜‎‏‪-‮⁦-⁩]/gu, ' ').replace(/\s+/g, ' ').trim()
  return (t.length > 32 ? t.slice(0, 31) + '…' : t) || '?'
}

/** Lo que manda la interfaz → filas limpias, o null si no hay nada que enseñar o no es válido. Nunca lanza. */
function cleanUpdate(u) {
  try {
    if (!u || typeof u !== 'object' || !Array.isArray(u.rows)) return null
    const rows = []
    for (const r of u.rows.slice(0, MAX_ROWS)) {
      if (!r || typeof r !== 'object') continue
      rows.push({
        n: cleanName(r.n),
        c: typeof r.c === 'string' && HEX_COLOR.test(r.c) ? r.c : '#5865f2',
        s: r.s === 1 ? 1 : 0,
        a: typeof r.a === 'string' && HASH.test(r.a) ? r.a : ''
      })
    }
    const more = Number.isInteger(u.more) && u.more > 0 ? Math.min(u.more, 99) : 0
    return rows.length ? { rows, more } : null
  } catch { return null }
}

/** Ajustes guardados → valores válidos (cualquier cosa rara vuelve al valor por defecto). */
function cleanPrefs(s = {}) {
  return {
    on: s.overlay === true,
    corner: CORNERS.includes(s.overlayCorner) ? s.overlayCorner : 'tr',
    size: Object.hasOwn(SIZES, s.overlaySize) ? s.overlaySize : 'm',
    mode: s.overlayMode === 'all' ? 'all' : 'speaking'
  }
}

/** Rectángulo de la ventana para `count` filas (más la de «+N» si `more`) en la esquina `corner` del área útil `wa` de la pantalla. */
function bounds(wa, corner, size, count, more = false) {
  const sz = SIZES[size] || SIZES.m
  const n = Math.max(1, Math.min(MAX_ROWS, count + (more ? 1 : 0)))
  const w = sz.w
  const h = 2 * PAD + n * sz.row + (n - 1) * GAP
  const x = corner === 'tl' || corner === 'bl' ? wa.x + MARGIN : wa.x + wa.width - w - MARGIN
  const y = corner === 'tl' || corner === 'tr' ? wa.y + MARGIN : wa.y + wa.height - h - MARGIN
  // una pantalla diminuta no deja que la ventana se salga de ella
  return { x: Math.max(wa.x, Math.round(x)), y: Math.max(wa.y, Math.round(y)), width: Math.min(w, wa.width), height: Math.min(h, wa.height) }
}

module.exports = { SIZES, PAD, GAP, MARGIN, CORNERS, MAX_ROWS, supported, cleanName, cleanUpdate, cleanPrefs, bounds }
