import { h, $, store, append } from './util.js'
import { icon } from './icons.js'
import { state, bus, setMembers, channel } from './state.js'
import { mountSidebar, openChannel } from './ui/sidebar.js'
import { mountChat, showChannel, onEvents as onEventsChat, touchRead } from './ui/chat.js'
import { mountMembers } from './ui/members.js'
import { mountRail } from './ui/rail.js'
import { startAfk } from './afk.js'
import { startPerf } from './perf.js'
import { startOverlayFeed } from './overlayfeed.js'
import { mountTools } from './ui/tools.js'
import { mountPorts, onPorts } from './ui/ports.js'
import { onServerEvent } from './ui/servers.js'
import { mountRecovery, onRecovery } from './ui/recovery.js'
import { mountMusic } from './ui/music.js'
import { openDigest, onNotice, onExpelled, mountEntering } from './ui/gov.js'
import { mountXfer, onXfer } from './ui/xfer.js'
import { mountVoiceView, render as renderVoiceView } from './ui/voiceview.js'
import { voice, musicBus } from './voice.js'
import { onRc } from './ui/control.js'
import { toast, setVoiceApi, openSettings } from './ui/overlays.js'
import { renderGate } from './ui/updategate.js'
import { play } from './sounds.js'
import { levelOf, counts, prune, roomCounts } from './mutelogic.js'
import { clashes, rawName } from './namelogic.js'
import { initTooltips } from './tooltip.js'

const isFirstLaunch = !store('firstRun')
const firstRun = store('firstRun') || (store('firstRun', Date.now()), Date.now())
let shownText = null

async function boot() {
  initTooltips()
  setVoiceApi(() => voice)
  const init = await window.humble.init()
  state.firstRun = firstRun
  state.settings = init.settings
  state.overlaySupported = init.overlaySupported === true
  state.rcClipHost = init.rcClipHost !== false
  state.version = init.version
  Object.assign(state, {
    me: init.me, server: init.server, channels: init.channels, status: init.status, platform: init.platform,
    pickerNeeded: init.pickerNeeded, limits: init.limits, iceServers: init.iceServers, releasesUrl: init.releasesUrl
  })
  // Cada sala tiene sus propios "leído hasta": los canales se llaman igual en todas.
  state.rooms = init.rooms || []
  if (state.rooms.length) state.mutes = prune(state.mutes, state.rooms.map((r) => r.id)) // salas que ya no tienes
  state.roomsLocked = !!init.roomsLocked
  state.backup = init.backup || { at: 0, due: false }
  state.roomId = init.room?.id || null
  state.gov = init.gov || null
  state.lastReadKey = 'lastRead:' + state.roomId
  state.lastRead = store(state.lastReadKey) || (state.rooms.length <= 1 ? store('lastRead') : null) || {} // lo de antes de las salas múltiples
  setMembers(init.members)
  for (const peer of init.dms || []) state.dms.set(peer, init.last['dm:' + peer]?.ts || 0)
  for (const id of [...state.channels.map((c) => c.id), ...[...state.dms.keys()].map((p) => 'dm:' + p)]) {
    const last = init.last[id]
    if (last && last.a !== state.me.id && last.ts > (state.lastRead[id] || firstRun)) state.unread.add(id)
  }
  state.view.ch = state.channels.find((c) => c.type === 'text')?.id

  const rail = h('nav.rail')
  const sidebar = h('aside#sidebar')
  const chat = h('section#chat.pane')
  const voiceView = h('section#voiceview.pane.hidden')
  const membersEl = h('aside#members')
  append($('#app'), [
    state.platform === 'win32' && h('div#titlebar', icon('logo', 14), h('span', state.server)),
    h('div.shell',
      rail,
      sidebar,
      h('main#main', chat, voiceView),
      membersEl)
  ])

  mountRail(rail)
  mountSidebar(sidebar)
  mountChat(chat)
  mountVoiceView(voiceView)
  mountMembers(membersEl)

  bus.on('view', onView)
  bus.on('toggleMembersClick', () => {
    state.showMembers = !state.showMembers
    store('showMembers', state.showMembers)
    bus.emit('toggleMembers')
  })
  const refreshBadge = () => {
    // Lo no leído de las demás salas también cuenta, salvo lo que hayas silenciado
    const others = state.rooms.filter((r) => !r.active).map((r) => roomCounts(state.mutes, r))
    const pings = [...state.mentions.values()].reduce((a, b) => a + b, 0) + others.reduce((a, c) => a + c.mentions, 0)
    const unread = state.unread.size + others.filter((c) => c.unread > 0).length
    document.title = (pings ? `(${pings}) ` : unread ? '• ' : '') + state.server
    window.humble.badge(pings || unread).catch(() => {}) // insignia en la barra de tareas / dock
  }
  bus.on('unread', refreshBadge)
  bus.on('rooms', refreshBadge)
  bus.on('rooms', () => { const t = document.querySelector('#titlebar span'); if (t) t.textContent = state.server })
  window.addEventListener('focus', touchRead)
  // Pulsar para hablar: tecla global (desde Electron) y, además, con la ventana enfocada.
  const pttKey = (e) => state.prefs.ptt?.on && state.prefs.ptt.key?.code && e.code === state.prefs.ptt.key.code
  window.addEventListener('keydown', (e) => { if (pttKey(e) && !e.repeat) voice.setPtt(true) })
  window.addEventListener('keyup', (e) => { if (pttKey(e)) voice.setPtt(false) })
  if (state.prefs.ptt?.on) window.humble.pttConfigure({ on: true, hook: state.prefs.ptt.key?.hook }).catch(() => {})
  // Atajos como en Discord (dentro de la ventana): Ctrl+Mayús+M silencia, Ctrl+Mayús+D ensordece.
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey && e.shiftKey) || !state.voice) return
    if (e.code === 'KeyM') { e.preventDefault(); voice.toggleMute() }
    if (e.code === 'KeyD') { e.preventDefault(); voice.toggleDeafen() }
  })
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a.link')
    if (a) { e.preventDefault(); window.humble.openExternal(a.href) }
  })
  document.addEventListener('contextmenu', (e) => { if (!e.target.closest('textarea,input')) e.preventDefault() })

  window.humble.onMessage(onMessage)
  startAfk()
  startPerf()
  startOverlayFeed()
  mountTools()
  mountMusic()
  onView()
  bus.emit('unread')
  mountEntering() // quien aún no es miembro ve solo una pantalla de espera
  mountXfer() // envíos directos de archivos grandes: ofertas y progreso
  mountPorts() // puertos compartidos («Jugar juntos»)
  mountRecovery() // recuperar la cuenta con ayuda de amigos
  catchUpGov()
  if (state.gov?.expelledMe) setTimeout(onExpelled, 600)
  const twin = clashes(state.me.name, state.members, state.me.id)[0] // entraste con un nombre que se confunde con el de alguien
  if (twin) setTimeout(() => { toast(`Tu nombre se parece al de «${rawName(twin)}». Elige otro para que nadie os confunda.`, 'warn', 15000); openSettings(voice, 'account') }, 1500)
  if (state.backup.due) setTimeout(() => toast(state.backup.at
    ? 'Hace más de un mes de tu última copia de seguridad. Ajustes → Mi cuenta → Copia de seguridad.'
    : 'Aún no tienes copia de seguridad de tu cuenta: si cambias de PC la perderías. Ajustes → Mi cuenta → Copia de seguridad.', 'info', 15000), 8000)
  if (isFirstLaunch) setTimeout(() => toast(`Tus amigos te verán como «${state.me.name}». Puedes cambiarlo en Ajustes (⚙ abajo a la izquierda).`), 1500)
}

/**
 * «Mientras no estabas»: al arrancar aún no ha llegado lo que se decidió en la sala (llega al sincronizar con los amigos), así
 * que se mira durante el primer minuto y se enseña en cuanto haya algo. Después, «lo último que viste» avanza mientras miras la app.
 */
function catchUpGov() {
  const seen = () => window.humble.govSeen().catch(() => {})
  const t0 = Date.now()
  let live = false // ya pasó la puesta al día: lo que ocurra ahora se ve en directo (avisos)
  const timer = setInterval(async () => {
    if (!state.gov?.governed) return
    // solo lo anterior a este arranque (lo que ocurre ahora ya se ve en directo con los avisos)
    const items = Date.now() - t0 < 60000 ? (await window.humble.govDigest().catch(() => [])).filter((i) => i.at < t0) : []
    if (items.length) { clearInterval(timer); openDigest(items, () => { live = true }) } // al cerrarlo se marca como visto
    else if (Date.now() - t0 >= 60000) { clearInterval(timer); live = true; seen() }
  }, 2000)
  const tick = () => { if (live && document.hasFocus()) seen() }
  window.addEventListener('focus', tick)
  setInterval(tick, 60000)
}

/**
 * Versión nueva (la actualización es obligatoria). 'grace': plazo para terminar lo que se hace, con cuenta atrás.
 * 'forced': se tapa toda la aplicación (la red ya está parada) y se sale de la llamada.
 */
let graceTimer = null
function showUpdate(u) {
  if (u.state === 'grace') {
    document.querySelector('.update-bar')?.remove()
    const left = () => Math.max(0, Math.ceil((u.deadline - Date.now()) / 1000))
    const text = h('span')
    const bar = h('div.update-bar', text)
    const tick = () => { text.textContent = `Hay una versión nueva (${u.version}) y es obligatoria: Pchat se actualizará en ${left()} s. Termina lo que estés haciendo.` }
    tick()
    clearInterval(graceTimer)
    graceTimer = setInterval(tick, 500)
    document.querySelector('.shell').parentNode.insertBefore(bar, document.querySelector('.shell'))
    return
  }
  if (u.state !== 'forced') return
  clearInterval(graceTimer)
  document.querySelector('.update-bar')?.remove()
  if (state.voice) voice.leave() // la red ya no está: se cuelga la llamada en vez de dejar el audio abierto sin control
  let layer = document.querySelector('.gate-overlay')
  if (!layer) { layer = h('main.setup.gate.gate-overlay'); document.body.append(layer) }
  renderGate(layer, u)
}

function onView() {
  const c = channel(state.view.ch)
  if (!c) { state.view.ch = state.channels.find((x) => x.type === 'text')?.id; return state.view.ch && onView() }
  const isText = c.type !== 'voice' // texto o conversación directa
  $('#chat').classList.toggle('hidden', !isText)
  $('#voiceview').classList.toggle('hidden', isText)
  if (isText) {
    if (shownText !== c.id) { shownText = c.id; showChannel(c.id) } else touchRead()
  } else renderVoiceView()
}

function onMessage(msg) {
  switch (msg.type) {
    case 'events': return onEvents(msg.evs, msg.updates)
    case 'typing': {
      const map = state.typing.get(msg.ch) || state.typing.set(msg.ch, new Map()).get(msg.ch)
      map.set(msg.id, Date.now() + 6000)
      return bus.emit('typing')
    }
    case 'members':
      setMembers(msg.members)
      state.me.name = state.byId.get(state.me.id)?.name || state.me.name
      voice.applyGov() // callar / silenciar por votación se aplican solos
      return voice.sync()
    case 'gov': state.gov = msg.view; return bus.emit('gov')
    case 'gov-notice': return onNotice(msg.items)
    case 'xfer': return onXfer(msg.ev)
    case 'ports': return onPorts(msg.ev)
    case 'gs': return onServerEvent(msg.ev)
    case 'recovery': return onRecovery(msg)
    case 'expelled': state.gov = { ...(state.gov || {}), expelledMe: true }; bus.emit('gov'); return onExpelled()
    case 'rooms': { // cambió la lista de salas o lo no leído de alguna
      state.rooms = msg.rooms
      state.roomsLocked = !!msg.locked
      const mine = msg.rooms.find((r) => r.active)
      if (mine) state.server = mine.name
      return bus.emit('rooms')
    }
    case 'status': state.status = msg.status; return bus.emit('status')
    case 'channels': {
      state.channels = msg.channels
      for (const id of [...state.unread]) if (!id.startsWith('dm:') && !channel(id)) state.unread.delete(id)
      if (state.voice && !channel(state.voice.ch)) voice.leave()
      bus.emit('channels')
      bus.emit('view') // si el canal que mirabas ya no existe, onView te lleva a otro
      return bus.emit('unread')
    }
    case 'signal': return voice.onSignal(msg.from, msg.data)
    case 'rc': return onRc(msg) // control remoto de pantalla: estado como anfitrión o como controlador
    case 'music': return musicBus.onPlayer?.(msg.evt) // el reproductor de «Escuchar juntos» cuenta su estado
    case 'toggleMute': return state.voice && voice.toggleMute()
    case 'ptt': return voice.setPtt(msg.down)
    case 'update': return showUpdate(msg)
    case 'open': return openChannel(msg.ch)
  }
}

function onEvents(evs, updates) {
  onEventsChat(evs, updates)
  let dmsChanged = false
  for (const ev of evs) {
    if (ev.dm) { state.dms.set(ev.ch.slice(3), Math.max(state.dms.get(ev.ch.slice(3)) || 0, ev.ts)); dmsChanged = true }
    notifyFor(ev)
  }
  if (dmsChanged) bus.emit('dms')
}

function notifyFor(ev) {
  if (ev.t !== 'msg' || ev.a === state.me.id) return
  const viewing = state.view.ch === ev.ch && document.hasFocus()
  const mentioned = ev.dm || ev.text.includes(`<@${state.me.id}>`) // un mensaje directo siempre cuenta como aviso
  const level = levelOf(state.mutes, state.roomId, ev.ch) // lo que hayas silenciado no cuenta, no avisa y no suena
  const counted = counts(level, mentioned)
  if (!viewing && counted && ev.ts > (state.lastRead[ev.ch] || firstRun)) {
    let changed = false
    if (!state.unread.has(ev.ch)) { state.unread.add(ev.ch); changed = true }
    if (mentioned) { state.mentions.set(ev.ch, (state.mentions.get(ev.ch) || 0) + 1); changed = true }
    if (changed) bus.emit('unread')
  }
  if (viewing || !counted || Date.now() - ev.ts > 30000) return // no avisar del historial que llega al sincronizar
  if (state.notify.desktop) {
    const who = state.byId.get(ev.a)?.name || 'Alguien'
    const body = (ev.text || '📎 Archivo').replace(/<@([0-9a-f]{64})>/g, (_s, id) => '@' + (state.byId.get(id)?.name || ''))
    const where = ev.dm ? 'mensaje directo' : '#' + (channel(ev.ch)?.name || '')
    window.humble.notify({ title: `${who} · ${where}`, body, ch: ev.ch }).catch(() => {})
  }
  if (state.notify.sounds && (mentioned || !document.hasFocus())) play('message')
}

boot().catch((e) => {
  console.error(e)
  document.body.append(h('pre', { style: { color: '#f23f42', padding: '24px' } }, 'Error al iniciar: ' + (e.stack || e)))
})
