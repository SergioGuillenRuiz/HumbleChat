// Lógica PURA del panel de un servidor de «Jugar juntos» (sin DOM; probada en test/serverlogic.test.js): tiempos legibles, cómo se
// colorea cada línea de la consola y qué cambia entre dos listas de jugadores. Lo que dibuja está en ui/serverpanel.js.

/** «3 min», «2 h 5 min», «1 d 3 h». Con `short`, lo de menos de un minuto es «< 1 min» (para las baldosas). */
export function fmtDur(ms, short = false) {
  const m = Math.floor(Math.max(0, Number(ms) || 0) / 60000)
  if (m < 1) return short ? '< 1 min' : 'menos de 1 min'
  if (m < 60) return `${m} min`
  const hh = Math.floor(m / 60)
  if (hh < 24) return `${hh} h ${m % 60} min`
  return `${Math.floor(hh / 24)} d ${hh % 24} h`
}

/** «hace 5 min», «hace 2 h», «hace 3 días» (con `now` inyectable para las pruebas). */
export function ago(ts, now = Date.now()) {
  const m = Math.round((now - ts) / 60000)
  if (m < 1) return 'ahora mismo'
  if (m < 60) return `hace ${m} min`
  const hh = Math.round(m / 60)
  if (hh < 24) return `hace ${hh} h`
  const d = Math.round(hh / 24)
  return `hace ${d} ${d === 1 ? 'día' : 'días'}`
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
/** Quita los códigos de color de terminal que algunos servidores escriben. */
export const stripAnsi = (s) => String(s).replace(ANSI, '')

/**
 * Cómo se enseña una línea de la consola. `cmd` = una orden que escribió la persona (el proceso principal la marca con «› »); el resto se
 * colorea por lo que dice: error, aviso o algo bueno (arrancó, se unió alguien, guardó).
 * @returns {{kind:'cmd'|'err'|'warn'|'ok'|'', text:string}}
 */
export function classifyLine(raw) {
  const t = stripAnsi(raw)
  if (t.startsWith('› ')) return { kind: 'cmd', text: t.slice(2) }
  if (/\bERROR\b|\/ERROR\]|Exception|\bFATAL\b|\bSEVERE\b/.test(t)) return { kind: 'err', text: t }
  if (/\bWARN(ING)?\b|\/WARN\]/.test(t)) return { kind: 'warn', text: t }
  if (/\bDone \(|joined the game|Starting minecraft|Saved the (game|world)/.test(t)) return { kind: 'ok', text: t }
  return { kind: '', text: t }
}

/** Una opción de lista con su valor guardado: si el valor no está entre las de siempre, se añade (así un select nunca queda en blanco). */
export function withValue(list, v) {
  const out = list.slice()
  if (Number.isFinite(v) && !out.includes(v)) out.push(v)
  return out.sort((a, b) => a - b)
}

/** Un nombre de jugador de Minecraft (lo que acepta el servidor): letras, números, «_» y «.» hasta 20. */
export const validPlayer = (n) => typeof n === 'string' && /^[A-Za-z0-9_.]{1,20}$/.test(n)

/**
 * Quién puede entrar tras tocar a una persona en «Solo las personas que elija»: se quita si estaba y se añade si no.
 * @param {string[]} allow @param {string} id @returns {string[]}
 */
export function toggleAllow(allow, id) {
  const set = new Set(allow)
  set.has(id) ? set.delete(id) : set.add(id)
  return [...set]
}

/** Al pasar de «toda la sala» a «solo las que elija» se parte de TODAS las personas (así no se corta a nadie sin querer) y se quitan las que sobren. */
export function startAllow(current, memberIds) {
  return current.length ? current.slice() : memberIds.slice()
}

/** Resumen de una política de copias para una línea: «cada 6 horas · una al apagarlo · se guardan las últimas 5» (o '' si no hay ninguna). */
export function backupSummary(p) {
  if (!p || (!p.backupEveryH && !p.backupOnStop)) return ''
  return [p.backupEveryH ? `cada ${p.backupEveryH} ${p.backupEveryH === 1 ? 'hora' : 'horas'}` : null, p.backupOnStop ? 'una al apagarlo' : null, `se guardan las últimas ${p.backupKeep}`].filter(Boolean).join(' · ')
}

/** Una frase de lo que pasa AHORA con el servidor rotativo (la interfaz no inventa: todo sale de `rotStatus`). */
export function rotLine(s) {
  const rs = s.rotStatus
  if (!rs) return ''
  if (!rs.running) return rs.noroom ? 'Abre la sala de este servidor para que funcione.' : 'Preparándolo…'
  if (rs.sync) return `Trayendo el mundo de ${rs.sync.fromName}…`
  if (rs.mine && rs.hosting) return 'Lo estás alojando tú.'
  if (rs.mine) return 'Encendiéndolo en tu equipo…'
  if (rs.holder && rs.alive) return `Lo aloja ${rs.holderName}.`
  if (rs.nocopy) return 'Aún no tienes el mundo: llegará en cuanto un amigo que lo tenga esté conectado.'
  if (rs.stopped) return 'Está apagado para todos.'
  if (rs.mode === 'claiming') return 'Voy a alojarlo yo…'
  return 'Nadie lo aloja ahora: se encenderá solo cuando le toque a alguien conectado.'
}
