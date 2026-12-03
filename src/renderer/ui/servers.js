// «Tus servidores» dentro de «Jugar juntos»: montar y arrancar el servidor de un juego (Minecraft primero) con un par de clics.
// Esta pantalla solo PIDE (src/main/gamemain.js hace el trabajo): descarga, Java, arranque y apagado. Abrirlo a la sala lo confirma la
// ventana propia del proceso principal, una sola vez por servidor; aquí no hay forma de darlo por hecho.
import { h } from '../util.js'
import { icon } from '../icons.js'
import { state } from '../state.js'
import { layer, toast } from './overlays.js'
import { play } from '../sounds.js'

const fail = (e) => toast(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 9000)
const GS = { games: [], servers: [], sys: { ramDefaultMb: 2048, totalMemMb: 8192 }, roomId: null }
const LOGS = new Map() // servidor → líneas (solo de los que se están mirando)
const watching = new Set() // servidores con el registro abierto
const moreOpen = new Set() // «Más» abierto
let removing = null // servidor cuyo borrado espera confirmación
const hooks = { redraw: null }
let timer = null

export const onServersChange = (fn) => { hooks.redraw = fn }
const redraw = () => hooks.redraw?.()

export async function refreshServers() {
  try { Object.assign(GS, await window.humble.gsState()) } catch { return }
  for (const id of watching) { try { LOGS.set(id, await window.humble.gsLogs(id)) } catch {} }
  redraw()
}
const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refreshServers, 120) }

/** Para la barra lateral: cuántos servidores propios hay encendidos. */
/** Puertos de los servidores que monta Pchat y que ya están abiertos a la sala (su tarjeta ya lo cuenta: no se repiten en «Lo que compartes»). */
export const managedSharedPorts = () => new Set(GS.servers.filter((s) => s.shared).map((s) => s.port))

export const serversInfo = () => ({ on: GS.servers.filter((s) => s.status === 'running' || s.status === 'starting').length, total: GS.servers.length })

/** Novedades del proceso principal. */
export function onServerEvent(ev) {
  if (!ev || typeof ev !== 'object') return
  if (ev.kind === 'ready') {
    toast(`«${ev.name}» ya está encendido.`, 'ok', 6000)
    if (state.notify.sounds) play('message')
  } else if (ev.kind === 'error') toast(`«${ev.name}»: ${ev.error || 'se ha parado.'}`, 'warn', 12000)
  else if (ev.kind === 'shared') toast(`Tus amigos ya pueden entrar a «${ev.name}»: les sale «Unirme».`, 'ok', 8000)
  refreshSoon()
}

const STATUS = {
  preparing: ['busy', 'Preparando'], starting: ['busy', 'Arrancando'], running: ['on', 'Encendido'], stopping: ['busy', 'Apagando'], stopped: ['', 'Apagado'], error: ['bad', 'Con problemas']
}

function stepText(s) {
  if (s.step === 'java') return 'Descargando Java…'
  if (s.step === 'java-unpack') return 'Preparando Java…'
  if (s.step === 'game') return `Descargando ${s.gameName}${s.stepVersion ? ' ' + s.stepVersion : ''}…`
  return 'Preparando…'
}

const addrOf = (s) => (s.port === 25565 ? 'localhost' : `localhost:${s.port}`)

function copy(text) { navigator.clipboard?.writeText(text).then(() => toast('Copiado: ' + text, 'ok', 2500)).catch(() => {}) }

async function act(fn) { try { await fn() } catch (e) { fail(e) } refreshServers() }

function card(s) {
  const [kind, label] = STATUS[s.status] || ['', s.status]
  const on = s.status === 'running'
  const pct = s.progress?.total ? Math.min(100, Math.round((s.progress.done / s.progress.total) * 100)) : null
  const sub = []
  if (s.version) sub.push(`${s.gameName} ${s.version}`); else sub.push(s.gameName)
  if (on) sub.push(`${s.online} de ${s.max} jugadores`)
  const players = on && s.players.length ? s.players.slice(0, 6).join(', ') + (s.players.length > 6 ? ` y ${s.players.length - 6} más` : '') : ''
  const open = s.open && !s.roomGone
  const main = h('div.srv-body',
    h('div.srv-head', h('span.srv-name', s.name), h('span.srv-chip' + (kind ? '.' + kind : ''), label)),
    h('div.srv-sub', sub.join(' · ')),
    players && h('div.srv-sub', 'Dentro: ' + players),
    s.status === 'preparing' && h('div.srv-prog',
      h('div.srv-sub', stepText(s) + (pct !== null ? ` ${pct} %` : ''), s.step === 'game' || s.step === 'java' ? ' (solo la primera vez)' : ''),
      h('div.srv-bar', h('i', { style: { width: Math.max(pct ?? 8, 3) + '%' } }))),
    s.status === 'starting' && h('div.srv-sub', 'Arrancando… la primera vez tarda un minuto, ya casi.'),
    s.status === 'error' && h('div.gov-why', s.error || 'Algo ha fallado.'),
    s.note && h('div.srv-sub', s.note),
    on && h('div.srv-join',
      h('span', 'Para jugar tú: en Minecraft, Multijugador → Añadir servidor → '),
      h('code', addrOf(s)), ' ',
      h('button.btn.secondary.small', { onclick: () => copy(addrOf(s)) }, 'Copiar')),
    on && (s.shared
      ? h('div.srv-sub.ok', { dataset: { shared: s.id } }, `✓ Abierto a «${s.roomName}»: tus amigos entran con «Unirme».`)
      : s.shareError ? h('div.gov-why', 'No se pudo abrir a la sala: ' + s.shareError)
        : open ? h('div.srv-sub', 'Abriéndolo a la sala…')
          : h('div.srv-sub', 'Ahora mismo solo entras tú: ábrelo a la sala para que entren tus amigos.')),
    s.roomGone && h('div.gov-why', 'La sala de este servidor ya no está: no se puede abrir a nadie.'),
    h('div.srv-actions',
      s.status === 'stopped' || s.status === 'error'
        ? h('button.btn.green.small', { dataset: { srvStart: s.id }, onclick: (e) => { e.currentTarget.disabled = true; act(() => window.humble.gsStart(s.id)) } }, s.status === 'error' ? 'Reintentar' : 'Encender')
        : null,
      on && h('button.btn.secondary.small', { dataset: { srvStop: s.id }, onclick: (e) => { e.currentTarget.disabled = true; act(() => window.humble.gsStop(s.id)) } }, 'Apagar'),
      s.status === 'preparing' && h('button.btn.secondary.small', { onclick: () => act(() => window.humble.gsCancel(s.id)) }, 'Cancelar'),
      s.status !== 'preparing' && s.status !== 'stopping' && !s.roomGone && h('button.btn.secondary.small', { dataset: { srvOpen: s.id }, onclick: () => act(() => window.humble.gsOpen(s.id, !s.open)) }, s.open ? 'Cerrar a la sala' : 'Abrir a la sala')),
    h('details.srv-more', { open: moreOpen.has(s.id) || undefined, ontoggle: (e) => { e.currentTarget.open ? moreOpen.add(s.id) : moreOpen.delete(s.id) } },
      h('summary', 'Más'),
      h('div.srv-actions',
        h('button.btn.secondary.small', { onclick: () => act(() => window.humble.gsFolder(s.id)) }, 'Abrir la carpeta'),
        h('button.btn.secondary.small', { onclick: () => { watching.has(s.id) ? watching.delete(s.id) : watching.add(s.id); refreshServers() } }, watching.has(s.id) ? 'Ocultar el registro' : 'Ver el registro'),
        removing === s.id
          ? [h('span.srv-sub', 'Se borra el servidor y su mundo.'), h('button.btn.danger.small', { dataset: { srvRemoveYes: s.id }, onclick: () => { removing = null; act(() => window.humble.gsRemove(s.id)) } }, 'Borrar'), h('button.btn.secondary.small', { onclick: () => { removing = null; redraw() } }, 'No')]
          : h('button.btn.secondary.small', { dataset: { srvRemove: s.id }, onclick: () => { removing = s.id; redraw() } }, 'Quitar…')),
      watching.has(s.id) && h('pre.srv-log', (LOGS.get(s.id) || []).slice(-80).join('\n') || 'Aún no hay nada en el registro.'),
      h('div.srv-sub', `Memoria: ${(s.ramMb / 1024).toFixed(s.ramMb % 1024 ? 1 : 0)} GB · puerto ${s.port} (solo en tu equipo)`)))
  return h('div.srv-card' + (on ? '.on' : ''), { dataset: { server: s.id, status: s.status } }, h('div.srv-ico', icon('server', 24)), main)
}

/** Las tarjetas de «Tus servidores» (y, si no hay ninguno, el aviso de que se puede montar uno). */
export function serversSection() {
  const g = GS.games[0]
  const newBtn = (cls = 'btn.brand') => h('button.' + cls, { dataset: { srvNew: '1' }, onclick: () => openCreate(g?.id || 'minecraft') }, g ? `Crear un servidor de ${g.name}` : 'Crear un servidor')
  if (!GS.servers.length) {
    return h('div.srv-empty', { dataset: { srvEmpty: '1' } },
      h('div.srv-empty-ico', icon('server', 30)),
      h('h3', 'Monta tu servidor en un clic'),
      h('p.muted', 'Pchat descarga el servidor de Minecraft, lo prepara y lo abre a tu sala. Tú solo le pones nombre.'),
      newBtn())
  }
  return h('div', h('div.srv-list', ...GS.servers.map(card)),
    GS.servers.length < 5 && h('div.srv-foot', newBtn('btn.secondary.small')))
}

// ───────────── Crear ─────────────
let draft = { name: '', eula: false, share: true, version: 'latest', ramMb: 0, maxPlayers: 10 }

export function openCreate(gameId) {
  if (document.querySelector('[data-srv-create]')) return
  const game = GS.games.find((g) => g.id === gameId) || GS.games[0]
  if (!game) return toast('Todavía no hay juegos disponibles.', 'warn')
  if (!draft.name) draft.name = `Servidor de ${state.me.name}`.slice(0, 40)
  if (!draft.ramMb) draft.ramMb = GS.sys.ramDefaultMb
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })

  const name = h('input.text', { maxLength: 40, spellcheck: false, value: draft.name, dataset: { f: 'srvName' }, oninput: (e) => { draft.name = e.target.value; sync() } })
  const eula = h('input', { type: 'checkbox', checked: draft.eula, dataset: { f: 'srvEula' }, onchange: (e) => { draft.eula = e.target.checked; sync() } })
  const share = h('input', { type: 'checkbox', checked: draft.share, dataset: { f: 'srvShare' }, onchange: (e) => { draft.share = e.target.checked } })
  const ramOpts = [1, 2, 3, 4, 6, 8, 12, 16].map((g) => g * 1024).filter((m) => m <= Math.max(2048, GS.sys.totalMemMb * 0.75))
  if (!ramOpts.includes(draft.ramMb)) ramOpts.push(draft.ramMb), ramOpts.sort((a, b) => a - b)
  const ram = h('select', { dataset: { f: 'srvRam' }, onchange: (e) => { draft.ramMb = Number(e.target.value) } },
    ...ramOpts.map((m) => h('option', { value: m, selected: m === draft.ramMb }, `${m / 1024} GB${m === GS.sys.ramDefaultMb ? ' (recomendado)' : ''}`)))
  const maxp = h('input.text', { type: 'number', min: 1, max: 100, value: draft.maxPlayers, dataset: { f: 'srvMax' }, oninput: (e) => { draft.maxPlayers = Number(e.target.value) || 10 } })
  const ver = h('select', { dataset: { f: 'srvVer' }, onchange: (e) => { draft.version = e.target.value } }, h('option', { value: 'latest', selected: draft.version === 'latest' }, 'La última (recomendado)'))
  let loaded = false
  const loadVersions = async () => {
    if (loaded) return
    loaded = true
    const v = await window.humble.gsVersions(game.id).catch(() => null)
    if (!v?.list?.length) return
    for (const id of v.list) ver.append(h('option', { value: id, selected: draft.version === id }, id))
  }
  const go = h('button.btn.brand', { dataset: { go: 'srvCreate' }, onclick: async () => {
    go.disabled = true
    go.textContent = 'Creando…'
    try {
      await window.humble.gsCreate({ game: game.id, name: draft.name, eula: draft.eula, share: draft.share, version: draft.version, ramMb: draft.ramMb, maxPlayers: draft.maxPlayers })
      draft = { name: '', eula: false, share: true, version: 'latest', ramMb: 0, maxPlayers: 10 }
      close()
      toast('Preparando tu servidor… puedes seguir usando Pchat mientras se descarga.', 'ok', 7000)
      refreshServers()
    } catch (e) { fail(e); go.disabled = false; go.textContent = 'Crear y encender' }
  } }, 'Crear y encender')
  const sync = () => { go.disabled = !draft.eula || !draft.name.trim() }

  el.append(h('div.modal.srv-create', { dataset: { srvCreate: '1' } },
    h('div.modal-body',
      h('div.srv-create-head', h('div.srv-ico', icon('server', 24)), h('div', h('h2', `Servidor de ${game.name}`), h('p.muted', 'Pchat lo descarga, lo prepara y lo enciende por ti.'))),
      h('label.field', 'Nombre', name),
      h('label.check.srv-eula', eula, h('span', ` Acepto el EULA de ${game.name}. `, game.eulaUrl && h('button.btn.link.small', { type: 'button', onclick: (e) => { e.preventDefault(); window.humble.openExternal(game.eulaUrl) } }, 'Leerlo'))),
      h('label.check', share, h('span', ' Abrirlo a mi sala al encenderlo (te lo preguntaré una vez)')),
      h('p.muted.srv-note', 'Se descarga el servidor oficial (unos 50 MB) y, si no tienes Java, también Java (otros 50 MB), cada cosa de su web oficial y comprobada. La primera vez tarda un par de minutos.'),
      h('details', { ontoggle: (e) => { if (e.currentTarget.open) loadVersions() } },
        h('summary', 'Avanzado'),
        h('label.field', 'Versión', ver),
        h('div.row', h('label.field', { style: { flex: '1' } }, 'Memoria', ram), h('label.field', { style: { flex: '1' } }, 'Jugadores como máximo', maxp)))),
    h('div.modal-foot', h('button.btn.secondary', { onclick: close }, 'Cancelar'), go)))
  sync()
  name.focus(); name.select()
}

export const _test = { GS }
