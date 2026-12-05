// «Jugar juntos»: compartir un puerto de tu equipo con la sala (un servidor de juego, una web de pruebas…) y usar los que te ofrecen.
// Todo viaja por la conexión cifrada que ya hay entre los miembros: nada de abrir puertos en el router ni de VPN, y nadie ve la IP de nadie.
// La confirmación de COMPARTIR la da el diálogo nativo del sistema (src/main/portmain.js): esta pantalla solo pide.
import { h, fill, fmtBytes } from '../util.js'
import { oi } from '../ownicons.js'
import { gameIcon } from '../gameicons.js'
import { state, bus } from '../state.js'
import { layer, toast } from './overlays.js'
import { play } from '../sounds.js'
import * as H from '../hostpicklogic.js'
import { serversSection, refreshServers, serversInfo, managedSharedPorts, onServersChange, gameByPort, GS } from './servers.js'
import { serverWorkspace, closeWorkspace } from './serverpanel.js'

const fail = (e) => toast(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 9000)
const S = { accept: true, shares: [], offers: [], others: [] }
let DET = null // servidores de juego que se ven abiertos en este equipo: { supported, games }
let refreshTimer = null
let render = null // redibuja el cuadro si está abierto
let LAT = null // última vista de latencias (core/lat.js)
const players = new Set() // quienes van a jugar (para recomendar anfitrión); vacío = todos los conectados
let draft = { name: '', port: '', proto: 'tcp', all: false, who: new Set(), adv: false } // lo que se está escribiendo (sobrevive a los redibujados)

const PROTO = (p) => p.toUpperCase()
const nameOf = (id) => state.byId.get(id)?.name || 'Alguien'

export async function refreshPorts() {
  try { Object.assign(S, await window.humble.portsState()) } catch { return }
  bus.emit('ports')
  render?.()
}
export async function refreshDetect() {
  try { DET = await window.humble.portsDetect() } catch { return }
  render?.()
}
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshPorts, 120) }

export function mountPorts() { refreshPorts(); refreshServers(); onServersChange(() => render?.()) }

/** Lo que hay activo (para la barra lateral): puertos que compartes, que usas y ofertas por abrir. */
export function portsInfo() {
  const using = S.offers.filter((o) => o.use).length
  const waiting = S.offers.filter((o) => !o.use && !o.down).length
  const others = S.others.reduce((n, o) => n + o.shares + o.uses, 0)
  const servers = serversInfo().on
  const managed = managedSharedPorts() // lo que comparte un servidor de Pchat ya cuenta como «servidor encendido»
  const sharing = S.shares.filter((s) => !managed.has(s.port)).length
  return { sharing, using, waiting, others, servers, any: sharing + using + waiting + others + servers > 0 }
}

/** Fila resumen de la barra lateral: siempre visible mientras compartas algo (así no se olvida). */
export function portsChip() {
  const i = portsInfo()
  if (!i.any) return null
  const parts = []
  if (i.servers) parts.push(i.servers === 1 ? 'tu servidor está encendido' : `${i.servers} servidores encendidos`)
  if (i.sharing) parts.push(`compartes ${i.sharing}`)
  if (i.using) parts.push(`usas ${i.using}`)
  if (i.waiting) parts.push(`${i.waiting} ${i.waiting === 1 ? 'oferta' : 'ofertas'}`)
  if (i.others) parts.push(`${i.others} en otras salas`)
  return h('div.cp-ports' + (i.sharing || i.others || i.servers ? '.live' : ''), { tip: 'Abrir «Jugar juntos»', tipPos: 'top', dataset: { portsChip: '1' }, onclick: () => openPorts() },
    oi('gamepad', 14), h('span.cp-ports-t', parts.join(' · ')))
}

/** Novedades del núcleo: una oferta, una retirada, alguien que se conecta a lo que compartes. */
const lastOffer = new Map()
export function onPorts(ev) {
  if (!ev || typeof ev !== 'object') return
  if (ev.kind === 'change' || ev.kind === 'other') return refreshSoon()
  const who = ev.hostName || ev.peerName || 'Alguien'
  if (ev.kind === 'offer') {
    const k = `${ev.hostId}|${ev.name}|${ev.hint}`
    if (Date.now() - (lastOffer.get(k) || 0) < 3000) return // «TCP y UDP» llegan como dos ofertas seguidas: un solo aviso
    lastOffer.set(k, Date.now())
    toast(ev.game ? `${who} ha abierto su servidor de ${ev.game}: «${ev.name}».` : `${who} comparte «${ev.name}».`, 'info', 20000, { label: 'Unirme', onclick: () => joinByKey(ev.hostId, ev.name, ev.hint) })
    if (state.notify.sounds) play('message')
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title: ev.game ? 'Servidor de juego abierto' : 'Te ofrecen un puerto', body: ev.game ? `${who} ha abierto su servidor de ${ev.game}: «${ev.name}»` : `${who} comparte «${ev.name}»`, ch: state.view.ch }).catch(() => {})
  } else if (ev.kind === 'detected' && ev.game) {
    const g = ev.game
    toast(`He visto tu servidor de ${g.name} (puerto ${g.port}). ¿Lo compartes con tus amigos de la sala?`, 'info', 25000, { label: 'Compartir con la sala', onclick: () => shareGame(g) })
    if (state.notify.sounds) play('message')
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title: 'Servidor de juego detectado', body: `${g.name}: ¿lo compartes con la sala?`, ch: state.view.ch }).catch(() => {})
  } else if (ev.kind === 'revoke') {
    toast(`${who} ha dejado de compartir «${ev.name}».`, 'warn', 8000)
  } else if (ev.kind === 'conn') {
    toast(`${who} se ha conectado a «${ev.name}» (puerto ${ev.port}, ${PROTO(ev.proto)}).`, 'info', 7000)
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title: 'Alguien usa tu puerto', body: `${who} se ha conectado a «${ev.name}»`, ch: state.view.ch }).catch(() => {})
  }
  refreshSoon()
}

// ───────────── El cuadro ─────────────
export function openPorts() {
  if (document.querySelector('[data-ports-modal]')) return
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const body = h('div.modal-body')
  let poll = null
  const shut = () => { clearInterval(poll); render = null; closeWorkspace(); close() }
  el.addEventListener('dismiss', () => { clearInterval(poll); render = null; closeWorkspace() })
  el.append(h('div.modal.wide.ports', { dataset: { portsModal: '1' } }, body,
    h('div.modal-foot', h('button.btn.brand', { onclick: shut }, 'Cerrar'))))
  render = () => { if (document.body.contains(el)) draw(body) }
  render()
  let n = 0
  const tick = async () => { LAT = await window.humble.portsLat().catch(() => LAT); await refreshPorts(); await refreshServers(); if (n++ % 2 === 0) await refreshDetect() }
  poll = setInterval(() => { if (document.body.contains(el)) tick(); else clearInterval(poll) }, 2000) // contadores, latencias y servidores en vivo
  tick()
}

/** Un apartado del cuadro: icono, título, cuántos hay y su contenido. */
const section = (icon, title, content, count) => h('section.jj-sec', h('div.jj-h', oi(icon, 16), h('h3', title), count ? h('span.cnt', String(count)) : null), content)

function draw(body) {
  // el panel de un servidor se crea una vez y se actualiza en su sitio: no se redibuja ni se pierde lo que se está tecleando
  const ws = serverWorkspace()
  body.parentElement?.classList.toggle('ws-on', !!ws)
  if (ws) {
    if (body.firstChild !== ws || body.childNodes.length !== 1) body.replaceChildren(ws)
    return
  }
  const typing = document.activeElement && body.contains(document.activeElement) && ['INPUT', 'SELECT'].includes(document.activeElement.tagName)
  if (typing) return // no se pisa lo que se está escribiendo (un redibujado le quitaría el foco al campo)
  const detected = (DET?.games || []).filter((g) => !g.shared)
  const managed = managedSharedPorts()
  const own = S.shares.filter((s) => !managed.has(s.port)) // lo de los servidores de Pchat ya sale en su tarjeta
  fill(body, h('div.jj',
    h('header.jj-hero',
      h('div.jj-hero-ico', oi('gamepad', 30)),
      h('div', h('h2', 'Jugar juntos'),
        h('p', 'Juega con tus amigos sin abrir puertos ni montar una VPN: todo va cifrado entre vosotros y nadie ve la dirección de nadie. Si un amigo abre un servidor, te saldrá aquí con un botón «Unirme».'))),
    S.others.length > 0 && h('div.jj-note', 'También tienes cosas activas en otras salas: ' + S.others.map((o) => `«${o.room}»${o.shares ? ` (compartes ${o.shares})` : ''}${o.uses ? ` (usas ${o.uses})` : ''}`).join(', ') + '.'),
    // 1) lo que casi todo el mundo viene a hacer: unirse a un amigo… o montar el suyo
    S.offers.length > 0 && section('globe', 'Te invitan a jugar', offersList(), S.offers.length),
    section('server', 'Tus servidores', serversSection(), GS.servers.length),
    // 2) un servidor que la persona ya tenía abierto por su cuenta
    detected.length > 0 && section('bolt', 'Ya tienes un servidor abierto', detectedList()),
    own.length > 0 && section('link', 'Lo que compartes', sharesList(own), own.length),
    !S.accept && h('p.muted', 'Tienes desactivadas las ofertas de tus amigos (Ajustes → Aplicación): no verás lo que compartan.'),
    h('details.jj-adv', { dataset: { portsAdv: '1' }, open: draft.adv || undefined, ontoggle: (e) => { draft.adv = e.currentTarget.open } },
      h('summary', oi('sliders', 16), 'Avanzado: compartir otro puerto y quién debería alojar', oi('chevd', 16)),
      shareForm(),
      h('h3', 'Quién debería alojar'),
      hostPick())))
}

// ───────────── Tu servidor (detectado) y unirse: un clic ─────────────
/** Compartir con TODA la sala el servidor detectado. El único paso que queda es el aviso del sistema. */
async function shareGame(g) {
  try {
    await window.humble.portsCreate({ port: g.port, name: g.name, protos: g.protos, all: true, allow: [] })
    toast(`Compartiendo ${g.name} con toda la sala. Tus amigos solo tienen que pulsar «Unirme».`, 'ok', 8000)
  } catch (e) { fail(e) }
  refreshPorts(); refreshDetect()
}

/** Unirse a lo que ofrece un amigo: se abre el puerto local (el mismo número del juego si está libre), se copia la dirección y se dice qué escribir. */
async function joinGroup(g) {
  const o = g[0]
  let want = o.hint
  let port = 0
  for (const x of g) { const r = await window.humble.portsUse(x.hostId, x.id, want); want = r.port; port = r.port } // «TCP y UDP»: el mismo número para los dos
  const addr = '127.0.0.1:' + port
  navigator.clipboard?.writeText(addr).catch(() => {})
  toast(`Listo. En el juego conéctate a ${addr} (ya está copiado). ${o.tip || ''}`.trim(), 'ok', 14000)
}
async function joinByKey(hostId, name, hint) {
  try {
    await refreshPorts()
    const g = S.offers.filter((o) => o.hostId === hostId && o.name === name && o.hint === hint && !o.use)
    if (!g.length) return toast('Esa oferta ya no está disponible.', 'warn')
    await joinGroup(g)
  } catch (e) { fail(e) }
  refreshPorts()
}

function detectedList() {
  const open = (DET?.games || []).filter((g) => !g.shared)
  return h('div.ports-list', ...open.map((g) => {
    const proto = g.protos.map(PROTO).join(' + ')
    const btn = g.reachable
      ? h('button.btn.green.pn-big', { dataset: { game: g.id }, onclick: async (e) => {
        e.currentTarget.disabled = true
        e.currentTarget.textContent = 'Esperando tu confirmación…'
        await shareGame(g)
      } }, 'Compartir con la sala')
      : null
    return h('div.pn.game', { dataset: { detected: g.id } },
      gameIcon(g.id, 48),
      h('div.pn-main',
        h('div.pn-t', g.name, h('span.pn-tag', `${proto} · puerto ${g.port}`)),
        g.reachable
          ? h('div.pn-s', 'Lo has abierto tú por tu cuenta. Compártelo con toda la sala y tus amigos entran con «Unirme».')
          : h('div.alert', oi('warn', 16), h('span', 'Este servidor solo escucha en una dirección concreta de tu red (algo como «server-ip» en su configuración): Pchat no puede llegar a él. Déjala vacía y reinícialo.'))),
      btn && h('div.pn-act', btn))
  }))
}

const whoText = (s) => (s.all ? 'toda la sala' : s.allow.map(nameOf).slice(0, 3).join(', ') + (s.allow.length > 3 ? ` y ${s.allow.length - 3} más` : ''))

function sharesList(list) {
  // un «TCP y UDP» se enseña como una sola fila
  const groups = new Map()
  for (const s of list) { const k = `${s.name}|${s.port}|${s.at}`; (groups.get(k) || groups.set(k, []).get(k)).push(s) }
  return h('div.ports-list', ...[...groups.values()].map((g) => {
    const s = g[0]
    const conns = g.reduce((n, x) => n + x.conns, 0)
    const who = [...new Set(g.flatMap((x) => x.peers.map((p) => p.name)))]
    return h('div.pn', { dataset: { share: s.id } },
      gameIcon(gameByPort(s.port, s.name)?.id || 'other', 48),
      h('div.pn-main',
        h('div.pn-t', s.name, h('span.pn-tag', g.map((x) => PROTO(x.proto)).join(' + ') + ' · puerto ' + s.port)),
        h('div.pn-s', 'Con: ' + whoText(s)),
        h('div.pn-s', conns ? `${conns} ${conns === 1 ? 'conexión' : 'conexiones'} ahora (${who.join(', ')}) · ${fmtBytes(g.reduce((n, x) => n + x.bytesIn + x.bytesOut, 0))} en total`
          : 'Nadie conectado ahora')),
      h('div.pn-act', h('button.btn.secondary.small', { dataset: { stop: s.id }, onclick: async () => { for (const x of g) await window.humble.portsStop(x.id).catch(fail); refreshPorts() } }, 'Dejar de compartir')))
  }))
}

function shareForm() {
  const members = state.members.filter((m) => m.id !== state.me.id)
  const note = h('div.gov-why')
  const name = h('input.text', { placeholder: 'Mi servidor', maxLength: 40, spellcheck: false, value: draft.name, dataset: { keep: 'redraw', f: 'name' }, oninput: (e) => { draft.name = e.target.value } })
  const port = h('input.text', { type: 'number', min: 1, max: 65535, placeholder: '25565', value: draft.port, dataset: { keep: 'redraw', f: 'port' }, oninput: (e) => { draft.port = e.target.value } })
  const proto = h('select', { dataset: { keep: 'redraw', f: 'proto' }, onchange: (e) => { draft.proto = e.target.value } },
    ...[['tcp', 'TCP (la mayoría de juegos y webs)'], ['udp', 'UDP (juegos de acción, Valheim, Factorio…)'], ['both', 'Los dos']].map(([v, t]) => h('option', { value: v, selected: draft.proto === v }, t)))
  const who = h('div.ports-who')
  const drawWho = () => who.replaceChildren(
    h('label.check', h('input', { type: 'radio', name: 'ports-who', checked: draft.all, dataset: { keep: 'redraw', f: 'all' }, onchange: () => { draft.all = true; drawWho() } }), ' Toda la sala (los de ahora y los que entren después)'),
    h('label.check', h('input', { type: 'radio', name: 'ports-who', checked: !draft.all, dataset: { keep: 'redraw', f: 'some' }, onchange: () => { draft.all = false; drawWho() } }), ' Solo con quien elija'),
    !draft.all && (members.length
      ? h('div.chips', ...members.map((m) => h('button.chip' + (draft.who.has(m.id) ? '.on' : ''), { type: 'button', dataset: { who: m.id }, onclick: () => { draft.who.has(m.id) ? draft.who.delete(m.id) : draft.who.add(m.id); drawWho() } }, m.name, !m.online && h('span.muted', ' (sin conexión)'))))
      : h('p.muted', 'No hay nadie más en la sala.')))
  drawWho()
  const probe = async () => {
    const p = Number(draft.port)
    note.textContent = ''
    if (!Number.isInteger(p) || p < 1 || p > 65535 || draft.proto === 'udp') return
    const up = await window.humble.portsProbe(p).catch(() => false)
    if (!up && Number(draft.port) === p) note.textContent = `Ahora mismo no hay nada escuchando en el puerto ${p} de tu equipo (¿está arrancado el servidor?). Puedes compartirlo igualmente: funcionará cuando lo arranques.`
  }
  port.addEventListener('change', probe)
  const go = h('button.btn.brand', { dataset: { go: 'share' }, onclick: async () => {
    const p = Number(draft.port)
    if (!Number.isInteger(p) || p < 1 || p > 65535) return toast('Escribe el número de puerto (1 a 65535).', 'warn')
    if (!draft.all && !draft.who.size) return toast('Elige con quién lo compartes.', 'warn')
    go.disabled = true
    go.textContent = 'Esperando tu confirmación…'
    try {
      await window.humble.portsCreate({ port: p, name: draft.name, protos: draft.proto === 'both' ? ['tcp', 'udp'] : [draft.proto], all: draft.all, allow: [...draft.who] })
      toast(`Compartiendo el puerto ${p}. Tus amigos lo verán en «Jugar juntos».`, 'ok')
      draft = { name: '', port: '', proto: 'tcp', all: false, who: new Set(), adv: draft.adv }
    } catch (e) { fail(e) }
    go.disabled = false
    go.textContent = 'Compartir…'
    refreshPorts()
  } }, 'Compartir…')
  return h('div.ports-new',
    h('h3', 'Compartir un puerto concreto'),
    h('div.ports-form',
      h('label.field', 'Nombre', name),
      h('div.row', h('label.field', { style: { flex: '1' } }, 'Puerto de tu equipo', port), h('label.field', { style: { flex: '2' } }, 'Protocolo', proto)),
      note,
      h('div.field', h('div.label', 'Con quién'), who),
      h('p.muted', 'Antes de compartir, el sistema te pedirá confirmación. Quien se conecte llegará a ese programa como si estuviera en tu propio equipo.'),
      go))
}

function offersList() {
  const groups = new Map()
  for (const o of S.offers) { const k = `${o.hostId}|${o.name}|${o.hint}`; (groups.get(k) || groups.set(k, []).get(k)).push(o) }
  return h('div.ports-list', ...[...groups.values()].map((g) => offerCard(g)))
}

function offerCard(g) {
  const o = g[0]
  const used = g.filter((x) => x.use)
  const down = g.every((x) => x.down)
  const port = used[0]?.use.port
  const conns = used.reduce((n, x) => n + x.use.conns, 0)
  const main = h('div.pn-main',
    h('div.pn-t', o.name, h('span.pn-tag', g.map((x) => PROTO(x.proto)).join(' + ')), h('span.pn-s', { style: { margin: 0 } }, `de ${o.hostName}`)),
    down && h('div.pn-s', `${o.hostName} no está conectado ahora mismo: la oferta vuelve cuando se reconecte.`),
    !used.length && !down && h('div.pn-s', 'Pulsa «Unirme» y te digo a qué dirección conectarte en el juego.'),
    used.length > 0 && h('div.pn-addr.ports-addr', h('span.pn-s', 'En tu juego, conéctate a'), h('code', '127.0.0.1:' + port),
      h('button.btn.secondary.small', { tip: 'Copiar la dirección', onclick: () => { navigator.clipboard?.writeText('127.0.0.1:' + port).then(() => toast('Copiado: 127.0.0.1:' + port, 'ok', 2500)).catch(() => {}) } }, oi('copy', 14), 'Copiar')),
    used.length > 0 && o.tip && h('div.pn-s', o.tip),
    used.some((x) => x.use.moved) && h('div.alert', oi('warn', 16), h('span', `El puerto ${o.hint} ya estaba ocupado en tu equipo, así que se abrió otro: usa el número de arriba.`)),
    used.length > 0 && h('div.pn-s', `${conns} ${conns === 1 ? 'conexión' : 'conexiones'} ahora · ${fmtBytes(used.reduce((n, x) => n + x.use.bytesIn + x.use.bytesOut, 0))} en total`))
  const btn = used.length
    ? h('button.btn.secondary.small', { dataset: { unuse: o.id }, onclick: async () => { for (const x of used) await window.humble.portsStopUse(x.hostId, x.id).catch(fail); refreshPorts() } }, 'Dejar de usar')
    : h('button.btn.green.pn-big', { dataset: { use: o.id }, disabled: down, onclick: async (e) => {
      e.currentTarget.disabled = true
      try { await joinGroup(g) } catch (err) { fail(err) }
      refreshPorts()
    } }, 'Unirme')
  return h('div.pn', { dataset: { offer: o.id } }, gameIcon(gameByPort(Number(o.hint), o.name)?.id || 'other', 48), main, h('div.pn-act', btn))
}

// ───────────── Quién debería alojar ─────────────
/** Las personas conectadas ahora (yo incluido), que son las que pueden jugar. */
const online = () => state.members.filter((m) => m.online || m.id === state.me.id)
const gradeClass = (ms) => 'lat-' + H.grade(ms)
const msText = (ms) => (ms === null || ms === undefined ? '—' : Math.round(ms) + ' ms')

function hostPick() {
  const people = online()
  const box = h('div.hostpick', { dataset: { hostpick: '1' } })
  if (people.length < 2) return h('p.muted', 'Cuando haya al menos dos personas conectadas verás aquí quién tiene mejor conexión con todos para alojar la partida.')
  const picked = people.filter((m) => !players.size || players.has(m.id))
  const { matrix, loads } = H.fromView(LAT || { me: state.me.id, mine: {}, reports: [] })
  const ranking = H.rank({ players: picked.map((m) => m.id), matrix, loads })
  const best = H.best(ranking)
  const name = (id) => (id === state.me.id ? 'tú' : nameOf(id))
  const who = h('div.chips', ...people.map((m) => h('button.chip' + (picked.includes(m) ? '.on' : ''), {
    type: 'button', dataset: { player: m.id },
    onclick: () => { if (!players.size) people.forEach((p) => players.add(p.id)); players.has(m.id) ? players.delete(m.id) : players.add(m.id); if (players.size >= people.length) players.clear(); render?.() }
  }, m.id === state.me.id ? m.name + ' (tú)' : m.name)))
  let verdict
  if (picked.length < 2) verdict = 'Marca al menos a dos personas que vayan a jugar.'
  else if (!LAT) verdict = 'Midiendo la conexión con cada uno…'
  else if (!best) verdict = 'Todavía no hay medidas suficientes entre todos (la primera tarda unos segundos, y hace falta que cada uno comparta las suyas).'
  else {
    const mine = best.id === state.me.id
    verdict = mine ? `Lo mejor es que alojes tú: el que peor lo tendría está a ${msText(best.max)}.`
      : `Lo mejor es que aloje ${nameOf(best.id)}: el que peor lo tendría está a ${msText(best.max)}.`
  }
  box.append(h('p.muted', 'Cada uno se conecta directamente con quien aloja, así que importa lo lejos que queda de TODOS. Se mide por la misma conexión que usará el juego.'),
    h('div.field', h('div.label', 'Quién va a jugar'), who),
    h('div.hostpick-verdict', { dataset: { verdict: best?.id || '' } }, verdict),
    ranking.length > 1 && h('table.hostpick-table', h('thead', h('tr', h('th', 'Alojaría'), h('th', 'El que peor lo tiene'), h('th', 'Media'), h('th', 'Carga'))),
      h('tbody', ...ranking.map((r, i) => h('tr' + (best && r.id === best.id ? '.best' : ''), { dataset: { cand: r.id } },
        h('td', h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, best && r.id === best.id && oi('crown', 14), r.id === state.me.id ? state.me.name + ' (tú)' : nameOf(r.id))),
        h('td', r.complete ? h('span.' + gradeClass(r.max), msText(r.max)) : h('span.muted', 'sin datos de ' + r.missing.map(name).join(', '))),
        h('td', r.complete ? msText(r.mean) : '—'),
        h('td', r.load === null ? '—' : r.load + ' %'))))),
    h('p.muted.hostpick-note', 'Es una recomendación: cada equipo cuenta sus propias medidas y, de cada enlace, se usa la más pesimista de las dos. Lo que no mide la aplicación (la subida de cada conexión, lo potente que es el equipo) también cuenta. Puedes dejar de compartir tus medidas en Ajustes → Aplicación.'))
  return box
}
