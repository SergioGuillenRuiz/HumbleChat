// Votaciones de la sala (lógica en core/gov.js): aquí nadie manda. Callar, silenciar, echar y también admitir a quien llega se vota
// entre todos y hace falta más de la mitad de los miembros. Quien no está conectado puede tener un representante que vote por él.
import { h, fill } from '../util.js'
import { icon } from '../icons.js'
import { state, bus, member } from '../state.js'
import { layer, toast, confirmModal, leaveRoomFlow } from './overlays.js'
import { play } from '../sounds.js'
import { clashes, rawName } from '../namelogic.js'

const fail = (e) => toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 8000)

// ───────────── Datos y textos ─────────────
const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
export const DURATIONS = [[10 * MIN, '10 minutos'], [HOUR, '1 hora'], [DAY, '24 horas'], [7 * DAY, '7 días'], [0, 'hasta que se levante']]

export const fmtDur = (ms) => (ms >= DAY ? `${Math.round(ms / DAY)} d` : ms >= HOUR ? `${Math.round(ms / HOUR)} h` : `${Math.round(ms / MIN)} min`)
const fmtLeft = (at) => { const ms = at - Date.now(); return ms <= 0 ? 'ya' : fmtDur(Math.max(ms, MIN)) }
export function fmtUntil(until) {
  if (!until) return 'que se levante'
  const d = new Date(until)
  const hm = d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? `las ${hm}` : `el ${d.toLocaleDateString('es', { day: 'numeric', month: 'short' })} a las ${hm}`
}

export const isGoverned = () => !!state.gov?.governed
export const myRole = () => state.gov?.me?.role || null
export const roleOfMember = (id) => state.byId.get(id)?.gov?.role || null

/** «Callar a Ana durante 1 h», «Echar a Luis de la sala»… */
export function describe(p) {
  const who = p.name || (p.w ? member(p.w).name : '') // quien pide entrar: el nombre que trae su petición
  const dur = p.d ? ` durante ${fmtDur(p.d)}` : ' hasta que se levante'
  switch (p.s) {
    case 'echar': return `Echar a ${who} de la sala`
    case 'callar': return `Callar a ${who} (no podrá escribir)${dur}`
    case 'silenciar': return `Silenciar a ${who} (no podrá hablar en las llamadas)${dur}`
    case 'levantar': return `Levantar ${p.x === 'silenciar' ? 'el silencio de voz' : 'la mordaza de texto'} de ${who}`
    case 'llave': return 'Renovar la llave de la sala (la actual se da por comprometida)'
    case 'norma': return p.d === 1 ? `Volver a permitir ${RULES[p.x]?.[0] || 'esto'} en la sala` : `No permitir ${RULES[p.x]?.[0] || 'esto'} en la sala`
    case 'admitir': {
      const twin = clashes(who, state.members, p.w)[0] // su nombre se confunde con el de alguien que ya está
      return `${who} quiere entrar en la sala` + (twin ? ` (ojo: su nombre se parece al de ${rawName(twin)})` : '')
    }
    default: return 'Propuesta'
  }
}

/** Reglas opcionales de la sala (core/gov.js POLICIES): [lo que se prohíbe, explicación]. Todo está permitido hasta que se vota lo contrario. */
export const RULES = {
  adjuntos: ['los adjuntos', 'Imágenes y archivos en los mensajes de los canales.'],
  envio: ['el envío directo de archivos', 'Ofrecer archivos grandes de equipo a equipo.'],
  puertos: ['compartir puertos (Jugar juntos)', 'Abrir servicios de un equipo a otros miembros.'],
  control: ['el control remoto de pantalla', 'Pedir manejar el ratón y el teclado de otra persona.'],
  musica: ['escuchar música juntos', 'La música de YouTube sincronizada en las llamadas.']
}

/** Mi voto en una propuesta, en palabras. */
function mineText(p) {
  const m = p.mine
  if (!m) return null
  if (m.how === 'direct') return `Has votado ${m.y ? 'a favor' : 'en contra'}.`
  if (m.how === 'delegated') return `Tu representante ${member(m.via).name} votó por ti mientras no estabas conectado: ${m.y ? 'a favor' : 'en contra'}.`
  return state.gov?.me?.delegate ? 'Todavía no has votado. Mientras estés conectado, vota tú: tu representante no puede hacerlo por ti.' : 'Todavía no has votado.'
}

export const pendingVotes = () => (state.gov?.proposals || []).filter((p) => p.canVote && p.mine?.how === 'none').length

// ───────────── Botón de la lista de miembros ─────────────
export function govButton() {
  if (!isGoverned()) return null
  const n = pendingVotes()
  return h('button.gov-btn' + (n ? '.alert' : ''), { onclick: () => openGov(), tip: 'Aquí nadie manda: se decide votando' },
    icon('people', 18), h('span', 'Votaciones'), n > 0 && h('span.gov-count', String(n)))
}

// ───────────── Panel de votaciones ─────────────
let panel = null

export function openGov() {
  if (panel?.el.isConnected) return
  const { el, close } = layer('modal-bg')
  const body = h('div.modal-body')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  el.append(h('div.modal.wide', body, h('div.modal-foot', h('button.btn.brand', { onclick: close }, 'Cerrar'))))
  panel = { el, close }
  const draw = () => { if (!el.isConnected) { off(); panel = null; return } fill(body, ...sections()) }
  const off = bus.on('gov', draw)
  const tick = setInterval(() => (el.isConnected ? draw() : clearInterval(tick)), 30000) // «caduca en…» sigue corriendo
  draw()
}

function sections() {
  const G = state.gov
  if (!G?.governed) {
    return [h('h2', 'Votaciones'), h('p.muted', 'Las votaciones de esta sala se activan solas en cuanto un miembro con historial abre la aplicación. Si acabas de entrar, espera unos segundos.')]
  }
  const open = G.proposals.filter((p) => p.status === 'open')
  const entries = open.filter((p) => p.s === 'admitir')
  const others = open.filter((p) => p.s !== 'admitir')
  const past = G.proposals.filter((p) => p.status !== 'open').slice(0, 8)
  const role = G.me.role
  return [
    h('h2', 'Votaciones'),
    h('p.muted', 'Aquí nadie manda: todos tienen el mismo rango. Para callar, silenciar o echar a alguien, y también para admitir a quien llega, se abre una votación y hace falta que más de la mitad de los miembros la apruebe.'),
    roleNote(role),
    entries.length > 0 && h('h3', `Quieren entrar (${entries.length})`),
    ...entries.map(card),
    h('h3', `Abiertas (${others.length})`),
    ...(others.length ? others.map(card) : [h('p.muted', 'No hay ninguna. Para proponer algo, pulsa el nombre de la persona y elige «Proponer una sanción».')]),
    role === 'miembro' && representative(G),
    past.length > 0 && h('h3', 'Recientes'),
    ...past.map(pastRow),
    ...(role === 'miembro' ? [h('h3', 'Reglas de la sala'), rulesBox(), h('h3', 'Llave de la sala'), keyBox()] : [])
  ].filter(Boolean)
}

function roleNote(role) {
  if (role === 'pendiente') return h('div.gov-note', 'Los miembros están votando si te admiten. Hasta entonces no puedes ver ni escribir nada de la sala.')
  if (role === 'expulsado') return h('div.gov-note.bad', 'Te han echado de esta sala por votación.')
  return null
}

function card(p) {
  const G = state.gov
  const pct = Math.min(100, Math.round((p.yes / Math.max(p.need, 1)) * 100))
  const myText = mineText(p)
  const vote = (y) => window.humble.govVote(p.id, y).catch(fail)
  const aboutMe = p.w === G.me_id
  const entry = p.s === 'admitir'
  const covers = (p.covers || []).map((id) => member(id).name)
  return h('div.gov-card',
    h('div.gov-title', describe(p)),
    h('div.gov-meta', `${entry ? 'Pide entrar' : 'Propone ' + member(p.author).name} · caduca en ${fmtLeft(p.expires)}`),
    h('div.gov-bar', h('div.gov-fill', { style: { width: pct + '%' } })),
    h('div.gov-count-line', `${p.yes} a favor · ${p.no} en contra · hacen falta ${p.need} a favor de ${p.total} miembros`),
    aboutMe && h('div.gov-note', entry ? 'Los miembros están votando tu entrada.' : 'Esta votación es sobre ti: no votas en ella.'),
    covers.length > 0 && h('div.gov-note', `Tu voto cuenta también por ${covers.join(', ')}, que no están conectados.`),
    p.canVote && h('div.gov-actions',
      myText && h('span.muted', myText),
      h('button.btn.green.small' + (p.mine?.how === 'direct' && p.mine.y ? '.on' : ''), { onclick: () => vote(true) }, entry ? 'Admitir' : 'A favor'),
      h('button.btn.danger.small' + (p.mine?.how === 'direct' && !p.mine.y ? '.on' : ''), { onclick: () => vote(false) }, entry ? 'Rechazar' : 'En contra')))
}

function pastRow(p) {
  const ok = p.status === 'approved'
  return h('div.gov-past' + (ok ? '.ok' : ''), h('span', ok ? 'Aprobada' : 'Caducó sin aprobarse'), h('span', describe(p)),
    h('span.muted', new Date(p.at).toLocaleDateString('es', { day: 'numeric', month: 'short' })))
}

/** Elegir a quien vota por mí cuando no estoy (cambiable en cualquier momento). */
function representative(G) {
  const others = G.members.filter((m) => m.id !== G.me_id)
  const sel = h('select', { onchange: () => window.humble.govDelegate(sel.value || null).then(() => toast(sel.value ? 'Representante guardado' : 'Votarás tú siempre', 'ok')).catch(fail) },
    h('option', { value: '' }, 'Nadie: voto yo siempre'),
    ...others.map((m) => h('option', { value: m.id, selected: m.id === G.me.delegate }, member(m.id).name)))
  const reps = (G.me.represents || []).map((id) => member(id).name)
  return h('div.gov-rep',
    h('h3', 'Mi representante'),
    h('p.muted', 'Si no estás conectado, la persona que elijas vota por ti para que las decisiones no se queden esperando. Mientras estés conectado, votas tú: tu representante no puede hacerlo en tu nombre. Puedes cambiarlo cuando quieras y al volver te contamos qué pasó.'),
    sel,
    reps.length > 0 && h('p.muted', `Te han elegido representante: ${reps.join(', ')}. Votas por ellos solo mientras no estén conectados.`))
}

/** La llave de la sala se renueva por votación (si se ha filtrado, o por si acaso): quien no esté en la sala se queda fuera. */
function keyBox() {
  return h('div.gov-rep',
    h('p.muted', 'Si crees que la llave de la sala la tiene quien no debe, propón renovarla: los miembros reciben la nueva solos y quien aún esté esperando entrar se queda fuera.'),
    h('button.btn.secondary.small', { onclick: () => propose({ s: 'llave' }, 'Renovar la llave de la sala') }, 'Proponer renovar la llave'))
}

/** Reglas de la sala: todo está permitido salvo lo que los miembros voten prohibir (y se puede volver a permitir votando). */
function rulesBox() {
  const pol = state.gov?.policy || {}
  const open = new Set((state.gov?.proposals || []).filter((p) => p.s === 'norma' && p.status === 'open').map((p) => p.x))
  return h('div.gov-rep', { dataset: { rules: '1' } },
    h('p.muted', 'Cada sala decide qué se puede hacer en ella. Por defecto todo está permitido; cambiarlo se vota como cualquier otra cosa.'),
    ...Object.entries(RULES).map(([k, [what, desc]]) => {
      const allowed = pol[k] !== false
      return h('div.gov-rule', { dataset: { rule: k, allowed: allowed ? '1' : '0' } },
        h('div', h('b', allowed ? 'Permitido' : 'No permitido'), ' · ', what, h('div.muted', desc)),
        h('button.btn.secondary.small', { disabled: open.has(k), onclick: () => propose({ s: 'norma', x: k, d: allowed ? 0 : 1 }, allowed ? `No permitir ${what} en la sala` : `Volver a permitir ${what} en la sala`) }, open.has(k) ? 'Votación abierta' : allowed ? 'Proponer prohibirlo' : 'Proponer permitirlo'))
    }))
}

async function propose(f, label) {
  const why = await window.humble.govWhy(f).catch(() => null)
  if (why) return toast(why, 'warn', 8000)
  const ok = await confirmModal({ title: 'Abrir una votación', body: h('p', `${label}. Se avisará a los miembros y hará falta que más de la mitad la apruebe.`), confirm: 'Abrir la votación' })
  if (!ok) return
  try { await window.humble.govPropose(f); toast('Votación abierta', 'ok') } catch (e) { fail(e) }
}

// ───────────── Proponer una sanción desde un perfil ─────────────
export function openProposeModal(id) {
  const m = member(id)
  const G = state.gov
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const gm = state.byId.get(id)?.gov || {}
  const kinds = [
    ['callar', 'Callar', 'No podrá escribir en los canales (los mensajes que escriba no se ven).'],
    ['silenciar', 'Silenciar', 'No podrá hablar en las llamadas.'],
    ['echar', 'Echar', 'Sale de la sala para siempre y se cambia la llave: no podrá volver ni leer lo nuevo.'],
    ...(gm.muted ? [['levantar:callar', 'Levantar la mordaza', 'Vuelve a poder escribir.']] : []),
    ...(gm.silenced ? [['levantar:silenciar', 'Levantar el silencio de voz', 'Vuelve a poder hablar.']] : [])
  ]
  let kind = kinds[0][0]
  let dur = HOUR
  const why = h('p.gov-why')
  const info = h('p.muted')
  const durSel = h('select', { onchange: () => { dur = Number(durSel.value); check() } }, ...DURATIONS.map(([v, t]) => h('option', { value: v, selected: v === dur }, t)))
  const go = h('button.btn.brand', { onclick: async () => {
    try { await window.humble.govPropose(proposal()); close(); toast('Votación abierta. Se avisa a los miembros.', 'ok') } catch (e) { fail(e) }
  } }, 'Abrir la votación')
  const proposal = () => {
    const [s, x] = kind.split(':')
    return { s, w: id, d: s === 'callar' || s === 'silenciar' ? dur : 0, x }
  }
  const list = h('div.gov-kinds')
  const durRow = h('label.field', 'Durante', durSel)
  async function check() {
    const [s] = kind.split(':')
    durRow.classList.toggle('hidden', !(s === 'callar' || s === 'silenciar'))
    const E = Math.max(0, (G?.voters || 0) - (roleOfMember(id) === 'miembro' ? 1 : 0))
    info.textContent = `Votan ${E} miembros (sin contar a ${m.name}); hacen falta ${Math.floor(E / 2) + 1} a favor.`
    const w = await window.humble.govWhy(proposal()).catch(() => null)
    why.textContent = w || ''
    go.disabled = !!w
  }
  const drawKinds = () => fill(list, ...kinds.map(([k, t, d]) => h('button.seg-item' + (kind === k ? '.active' : ''), { onclick: () => { kind = k; drawKinds(); check() } }, h('b', t), h('small', d))))
  drawKinds()
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', `Proponer una sanción a ${m.name}`),
      h('p.muted', 'Nadie puede sancionar por su cuenta: se abre una votación entre todos los miembros de la sala.'),
      list, durRow, info, why),
    h('div.modal-foot', h('button.btn.link', { onclick: close }, 'Cancelar'), go)))
  check()
}

// ───────────── Resumen «mientras no estabas» ─────────────
export function openDigest(items, onDone = () => {}) {
  if (!items?.length) return
  const { el, close } = layer('modal-bg')
  const done = () => { close(); window.humble.govSeen().catch(() => {}); onDone() }
  el.addEventListener('dismiss', done)
  el.addEventListener('mousedown', (e) => { if (e.target === el) done() })
  const line = (it) => {
    if (it.k === 'rep') return h('li', `Tu representante ${member(it.to).name} ya no está en la sala: vuelves a votar tú.`)
    const how = it.mine?.how === 'direct' ? ` Votaste ${it.mine.y ? 'a favor' : 'en contra'}.`
      : it.mine?.how === 'delegated' ? ` Tu representante ${member(it.mine.via).name} votó ${it.mine.y ? 'a favor' : 'en contra'} por ti mientras no estabas conectado.`
        : it.mine ? ' No votaste.' : ''
    if (it.k === 'decision' && it.s === 'admitir' && it.w === state.me.id) return h('li', h('b', 'Te han admitido: '), 'los miembros han votado a favor de tu entrada.')
    if (it.k === 'decision') return h('li', h('b', 'Aprobada: '), describe(it), how)
    if (it.k === 'expired') return h('li', h('b', 'Caducó sin aprobarse: '), describe(it))
    return h('li', h('b', 'Espera tu voto: '), describe(it), ` (caduca en ${fmtLeft(it.expires)})`)
  }
  const anyOpen = items.some((i) => i.k === 'open')
  el.append(h('div.modal',
    h('div.modal-body', h('h2', 'Mientras no estabas'),
      h('p.muted', 'Esto es lo que se ha decidido en la sala desde la última vez que miraste.'),
      h('ul.gov-digest', ...items.map(line))),
    h('div.modal-foot',
      anyOpen && h('button.btn.secondary', { onclick: () => { done(); openGov() } }, 'Ir a las votaciones'),
      h('button.btn.brand', { onclick: done }, 'Entendido'))))
}

// ───────────── Avisos y estados ─────────────
export function onNotice(items) {
  const show = (kind, text, title) => {
    toast(text, kind === 'new' ? 'warn' : 'info', 9000)
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title, body: text, ch: state.view.ch }).catch(() => {})
  }
  // Un aviso por cada petición o propuesta: el grupo es pequeño y cada entrada hay que votarla
  for (const it of items) {
    if (it.k === 'new' && it.s === 'admitir') show('new', `${describe(it)}. Vota en «Votaciones».`, 'Quiere entrar alguien')
    else if (it.k === 'new') show('new', `${member(it.author).name} propone: ${describe(it)}. Vota en «Votaciones».`, 'Nueva votación')
    else show('decision', `Se ha aprobado: ${describe(it)}.`, 'Votación aprobada')
  }
  if (state.notify.sounds) play('message')
}

let expelledShown = false
export function onExpelled() {
  if (expelledShown) return
  expelledShown = true
  const { el, close } = layer('modal-bg')
  const room = state.rooms.find((r) => r.active) || { id: state.roomId, name: state.server }
  el.append(h('div.modal',
    h('div.modal-body', h('h2', 'Te han echado de esta sala'),
      h('p', 'Los miembros lo han votado. Ya no puedes escribir ni recibir mensajes nuevos de esta sala. Lo que ya tenías en tu equipo sigue ahí.')),
    h('div.modal-foot',
      h('button.btn.link', { onclick: close }, 'Seguir viendo el historial'),
      h('button.btn.danger', { onclick: () => { close(); leaveRoomFlow(room) } }, 'Salir de la sala'))))
}

/** Un motivo (o null) por el que no puedo escribir ahora en el canal que miro. */
export function writeLock(isDm) {
  if (state.gov?.expelledMe) return 'Te han echado de esta sala por votación.'
  const mine = state.byId.get(state.me.id)?.gov?.muted
  if (mine && !isDm) return `Te han callado por votación hasta ${fmtUntil(mine.until)}.`
  return null
}

/** Etiqueta pequeña junto al nombre en la lista de miembros. */
export function memberTag(m) {
  const g = m.gov
  if (!g) return null
  if (g.muted) return h('span.m-tag.bad', { tip: 'Callado por votación' }, 'callado')
  if (g.silenced) return h('span.m-tag.bad', { tip: 'Silenciado en las llamadas por votación' }, 'silenciado')
  if (g.role === 'pendiente') return h('span.m-tag', { tip: 'Los miembros están votando si lo admiten' }, 'pendiente')
  return null
}

// ───────────── Quien aún no es miembro: no ve ni escribe nada de la sala ─────────────
/**
 * Tapa toda la sala (menos la barra de salas) mientras los miembros votan la entrada. La aplicación ya no recibe nada de la sala
 * (ver node.js: conexión limitada); esto solo lo dice con claridad. Al ser admitido se recarga la interfaz con la sala entera.
 */
export function mountEntering() {
  let wall = null
  let was = !!state.gov?.entering
  const render = () => {
    const entering = !!state.gov?.entering
    if (!entering) {
      wall?.remove()
      wall = null
      if (was) location.reload() // lo han admitido: se vuelve a cargar con lo que ya le llega
      was = false
      return
    }
    was = true
    const shell = document.querySelector('.shell')
    if (!shell) return
    const mineP = (state.gov.proposals || []).find((p) => p.s === 'admitir' && p.status === 'open' && p.w === state.gov.me_id)
    const room = state.rooms.find((r) => r.active) || { id: state.roomId, name: state.server }
    const content = h('div.wall-box',
      h('div.setup-logo', icon('people', 34)),
      h('h1', 'Esperando a que te admitan'),
      h('p.muted', 'Los miembros de la sala tienen que aprobar tu entrada por votación (hace falta más de la mitad). Hasta entonces no puedes ver ni escribir nada de la sala, y por seguridad tu equipo no se conecta con nadie: así no ves la dirección (IP) de ningún miembro. No tienes que hacer nada: cuando te admitan, entrarás solo (puede tardar un par de minutos).'),
      mineP && h('p.wall-count', `${mineP.yes} a favor de los ${mineP.need} que hacen falta · caduca en ${fmtLeft(mineP.expires)}`),
      !mineP && h('p.muted', 'Tu petición espera en el buzón de la sala. Los miembros la ven cuando están conectados; no podrás ver cómo va la votación hasta que te admitan.'),
      h('button.btn.secondary', { onclick: () => leaveRoomFlow(room) }, 'Salir de esta sala'))
    if (!wall) { wall = h('div.pending-wall'); shell.append(wall) }
    fill(wall, content)
  }
  bus.on('gov', render)
  render()
}
