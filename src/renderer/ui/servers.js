// «Tus servidores» dentro de «Jugar juntos»: Pchat enciende, vigila y apaga el servidor de CUALQUIER juego que tengas en una carpeta, y lo abre
// a tu sala. No descarga nada: tú traes el servidor. Esta pantalla solo PIDE (src/main/gamemain.js hace el trabajo): la carpeta y el archivo
// los eliges con el diálogo del sistema, y abrirlo a la sala lo confirma la ventana propia del proceso principal, una sola vez por servidor;
// aquí no hay forma de dar nada por hecho.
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

/** Puertos de los servidores que monta Pchat y que ya están abiertos a la sala (su tarjeta ya lo cuenta: no se repiten en «Lo que compartes»). */
export const managedSharedPorts = () => new Set(GS.servers.filter((s) => s.shared).map((s) => s.port))

/** Para la barra lateral: cuántos servidores propios hay encendidos. */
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
  starting: ['busy', 'Arrancando'], running: ['on', 'Encendido'], stopping: ['busy', 'Apagando'], stopped: ['', 'Apagado'], error: ['bad', 'Con problemas']
}
const KIND = { jar: 'Java', script: 'script', exe: 'programa' }

const addrOf = (s) => `localhost:${s.port}`

function copy(text) { navigator.clipboard?.writeText(text).then(() => toast('Copiado: ' + text, 'ok', 2500)).catch(() => {}) }

async function act(fn) { try { await fn() } catch (e) { fail(e) } refreshServers() }

function card(s) {
  const [kind, label] = STATUS[s.status] || ['', s.status]
  const on = s.status === 'running'
  const sub = [s.gameName, s.file]
  if (on && s.max) sub.push(`${s.online} de ${s.max} jugadores`)
  const players = on && s.players.length ? s.players.slice(0, 6).join(', ') + (s.players.length > 6 ? ` y ${s.players.length - 6} más` : '') : ''
  const open = s.open && !s.roomGone
  const main = h('div.srv-body',
    h('div.srv-head', h('span.srv-name', s.name), h('span.srv-chip' + (kind ? '.' + kind : ''), label)),
    h('div.srv-sub', sub.join(' · ')),
    players && h('div.srv-sub', 'Dentro: ' + players),
    s.status === 'starting' && h('div.srv-prog', h('div.srv-sub', 'Arrancando… algunos juegos tardan un minuto o más.'), h('div.srv-bar.indet', h('i'))),
    s.status === 'error' && h('div.gov-why', s.error || 'Algo ha fallado.'),
    s.note && h('div.srv-sub', s.note),
    on && h('div.srv-join',
      h('span', (s.tip || 'Para jugar tú, en el juego conéctate a') + ' '),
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
      (on || s.status === 'starting') && h('button.btn.secondary.small', { dataset: { srvStop: s.id }, onclick: (e) => { e.currentTarget.disabled = true; act(() => window.humble.gsStop(s.id)) } }, on ? 'Apagar' : 'Parar'),
      s.status !== 'stopping' && !s.roomGone && h('button.btn.secondary.small', { dataset: { srvOpen: s.id }, onclick: () => act(() => window.humble.gsOpen(s.id, !s.open)) }, s.open ? 'Cerrar a la sala' : 'Abrir a la sala')),
    h('details.srv-more', { open: moreOpen.has(s.id) || undefined, ontoggle: (e) => { e.currentTarget.open ? moreOpen.add(s.id) : moreOpen.delete(s.id) } },
      h('summary', 'Más'),
      h('div.srv-actions',
        h('button.btn.secondary.small', { onclick: () => act(() => window.humble.gsFolder(s.id)) }, 'Abrir la carpeta'),
        h('button.btn.secondary.small', { onclick: () => { watching.has(s.id) ? watching.delete(s.id) : watching.add(s.id); refreshServers() } }, watching.has(s.id) ? 'Ocultar el registro' : 'Ver el registro'),
        removing === s.id
          ? [h('span.srv-sub', 'Pchat deja de gestionarlo. Tu carpeta y tu mundo no se tocan.'), h('button.btn.danger.small', { dataset: { srvRemoveYes: s.id }, onclick: () => { removing = null; act(() => window.humble.gsRemove(s.id)) } }, 'Quitar'), h('button.btn.secondary.small', { onclick: () => { removing = null; redraw() } }, 'No')]
          : h('button.btn.secondary.small', { dataset: { srvRemove: s.id }, onclick: () => { removing = s.id; redraw() } }, 'Quitar de Pchat…')),
      watching.has(s.id) && h('pre.srv-log', (LOGS.get(s.id) || []).slice(-80).join('\n') || 'Aún no hay nada en el registro.'),
      h('div.srv-sub', `Carpeta: ${s.dir}`),
      h('div.srv-sub', `Puerto ${s.port} (${s.protos.join(' y ').toUpperCase()})${s.kind === 'jar' ? ` · memoria ${(s.ramMb / 1024).toFixed(s.ramMb % 1024 ? 1 : 0)} GB` : ''}${s.args.length ? ` · argumentos: ${s.args.join(' ')}` : ''}`)))
  return h('div.srv-card' + (on ? '.on' : ''), { dataset: { server: s.id, status: s.status } }, h('div.srv-ico', icon('server', 24)), main)
}

/** Las tarjetas de «Tus servidores» (y, si no hay ninguno, la invitación a añadir uno). */
export function serversSection() {
  const newBtn = (cls = 'btn.brand', text = 'Elegir la carpeta de mi servidor') => h('button.' + cls, { dataset: { srvNew: '1' }, onclick: () => openCreate() }, text)
  if (!GS.servers.length) {
    return h('div.srv-empty', { dataset: { srvEmpty: '1' } },
      h('div.srv-empty-ico', icon('server', 30)),
      h('h3', 'Enciende tu servidor desde Pchat'),
      h('p.muted', 'Elige la carpeta donde tienes el servidor de tu juego (Minecraft, Terraria, Valheim…). Pchat lo enciende, lo apaga y lo abre a tu sala. No descarga nada: el servidor lo traes tú.'),
      newBtn())
  }
  return h('div', h('div.srv-list', ...GS.servers.map(card)),
    GS.servers.length < 5 && h('div.srv-foot', newBtn('btn.secondary.small', 'Añadir otro servidor')))
}

// ───────────── Añadir ─────────────
/** Pide la carpeta con el diálogo del sistema y enseña lo que se ha encontrado en ella. */
export async function openCreate() {
  if (document.querySelector('[data-srv-create]')) return
  let view
  try { view = await window.humble.gsPick() } catch (e) { return fail(e) }
  if (view) showCreate(view)
}

function showCreate(first) {
  let view = first
  const d = {
    cand: 0, game: view.game?.id ?? '', name: (view.game ? `${view.game.name} de ${state.me.name}` : `Servidor de ${state.me.name}`).slice(0, 40),
    port: view.mc?.port ?? view.game?.port ?? '', protos: view.game?.protos ?? ['tcp'], portEdited: false, eula: false, offline: view.mc?.offline ?? false, share: true,
    ramMb: GS.sys.ramDefaultMb, maxPlayers: view.mc?.maxPlayers ?? 10, args: ''
  }
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const box = h('div.modal.srv-create', { dataset: { srvCreate: '1' } })
  el.append(box)

  const gameInfo = () => GS.games.find((g) => g.id === d.game) || null
  const needEula = () => d.game === 'minecraft' && !view.eula
  const portOk = () => Number.isInteger(Number(d.port)) && Number(d.port) >= 1024 && Number(d.port) <= 65535
  const valid = () => !!d.name.trim() && view.candidates.length > 0 && portOk() && (!needEula() || d.eula)
  const go = h('button.btn.brand', { dataset: { go: 'srvCreate' }, onclick: async () => {
    go.disabled = true
    go.textContent = 'Añadiendo…'
    try {
      await window.humble.gsCreate({
        pick: view.pick, cand: d.cand, game: d.game, name: d.name, port: Number(d.port), protos: d.protos, args: d.args, share: d.share,
        eula: d.eula || view.eula, offline: d.game === 'minecraft' ? d.offline : undefined, ramMb: d.ramMb, maxPlayers: d.game === 'minecraft' ? d.maxPlayers : undefined
      })
      close()
      toast('Encendiendo tu servidor…', 'ok', 5000)
      refreshServers()
    } catch (e) { fail(e); go.textContent = 'Añadir y encender'; go.disabled = !valid() }
  } }, 'Añadir y encender')
  const sync = () => { go.disabled = !valid() }

  const build = () => {
    const g = gameInfo()
    const cand = h('select', { dataset: { f: 'srvFile' }, style: { flex: '1', minWidth: '0' }, onchange: (e) => { d.cand = Number(e.target.value) } },
      ...view.candidates.map((c) => h('option', { value: c.n, selected: c.n === d.cand }, `${c.rel} (${KIND[c.kind] || c.kind})`)))
    const gameSel = h('select', { dataset: { f: 'srvGame' }, onchange: (e) => {
      d.game = e.target.value
      const gi = gameInfo()
      if (!d.portEdited) { d.port = (d.game === 'minecraft' && view.mc?.port) || gi?.port || d.port; }
      if (gi) d.protos = gi.protos.slice()
      build()
    } }, h('option', { value: '', selected: !d.game }, 'Otro juego (no está en la lista)'), ...GS.games.map((x) => h('option', { value: x.id, selected: x.id === d.game }, x.name)))
    const name = h('input.text', { maxLength: 40, spellcheck: false, value: d.name, dataset: { f: 'srvName' }, oninput: (e) => { d.name = e.target.value; sync() } })
    const port = h('input.text', { type: 'number', min: 1024, max: 65535, value: d.port, placeholder: 'p. ej. 25565', dataset: { f: 'srvPort' }, oninput: (e) => { d.port = e.target.value; d.portEdited = true; sync() } })
    const eula = h('input', { type: 'checkbox', checked: d.eula, dataset: { f: 'srvEula' }, onchange: (e) => { d.eula = e.target.checked; sync() } })
    const offline = h('input', { type: 'checkbox', checked: d.offline, dataset: { f: 'srvOffline' }, onchange: (e) => { d.offline = e.target.checked } })
    const share = h('input', { type: 'checkbox', checked: d.share, dataset: { f: 'srvShare' }, onchange: (e) => { d.share = e.target.checked } })
    const proto = (p) => h('label.check.inline', h('input', { type: 'checkbox', checked: d.protos.includes(p), dataset: { f: 'srvProto-' + p }, onchange: (e) => { d.protos = ['tcp', 'udp'].filter((x) => (x === p ? e.target.checked : d.protos.includes(x))); if (!d.protos.length) { d.protos = [p]; e.target.checked = true } } }), ' ' + p.toUpperCase())
    const jar = view.candidates[d.cand]?.kind === 'jar'
    const ramOpts = [1, 2, 3, 4, 6, 8, 12, 16].map((x) => x * 1024).filter((m) => m <= Math.max(2048, GS.sys.totalMemMb * 0.75))
    if (!ramOpts.includes(d.ramMb)) ramOpts.push(d.ramMb), ramOpts.sort((a, b) => a - b)
    const ram = h('select', { dataset: { f: 'srvRam' }, onchange: (e) => { d.ramMb = Number(e.target.value) } }, ...ramOpts.map((m) => h('option', { value: m, selected: m === d.ramMb }, `${m / 1024} GB${m === GS.sys.ramDefaultMb ? ' (recomendado)' : ''}`)))
    const maxp = h('input.text', { type: 'number', min: 1, max: 100, value: d.maxPlayers, dataset: { f: 'srvMax' }, oninput: (e) => { d.maxPlayers = Number(e.target.value) || 10 } })
    const args = h('input.text', { maxLength: 300, spellcheck: false, value: d.args, placeholder: 'p. ej. -world "Mi mundo"', dataset: { f: 'srvArgs' }, oninput: (e) => { d.args = e.target.value } })

    box.replaceChildren(
      h('div.modal-body',
        h('div.srv-create-head', h('div.srv-ico', icon('server', 24)),
          h('div', h('h2', view.game ? `Servidor de ${view.game.name}` : 'Servidor propio'), h('p.muted', { dataset: { srvFolder: '1' } }, view.game ? `Reconocido en «${view.folder}».` : `No he reconocido el juego de «${view.folder}»: dime cuál es abajo.`))),
        view.candidates.length
          ? h('label.field', 'Se arranca con', h('div.row', cand, h('button.btn.secondary.small', { type: 'button', dataset: { f: 'srvPickFile' }, onclick: async () => { try { view = await window.humble.gsPickFile(view.pick); d.cand = 0; build(); sync() } catch (e) { fail(e) } } }, 'Otro archivo…')))
          : h('div.gov-why', { dataset: { srvNoFile: '1' } }, 'No encuentro cómo se arranca este servidor. Elige tú el archivo (un programa, un .bat/.sh o un .jar).',
            h('div', h('button.btn.secondary.small', { type: 'button', dataset: { f: 'srvPickFile' }, onclick: async () => { try { view = await window.humble.gsPickFile(view.pick); d.cand = 0; build(); sync() } catch (e) { fail(e) } } }, 'Elegir archivo…'))),
        view.needsJava && jar && h('div.gov-why', { dataset: { srvNoJava: '1' } }, 'Este servidor es un .jar y hace falta Java, que no encuentro en tu equipo. Instálalo antes de encenderlo (por ejemplo OpenJDK 21 o más nuevo).'),
        !view.game || !g ? h('label.field', 'Juego', gameSel) : null,
        h('label.field', 'Nombre', name),
        !(d.game && g) ? h('label.field', 'Puerto del servidor', port, h('span.muted.srv-note', ' El número que usa el juego (en su configuración o en su documentación).')) : null,
        needEula() && h('label.check.srv-eula', eula, h('span', ` Acepto el EULA de Minecraft. `, h('button.btn.link.small', { type: 'button', onclick: (e) => { e.preventDefault(); window.humble.openExternal(GS.games.find((x) => x.id === 'minecraft')?.eulaUrl || 'https://aka.ms/MinecraftEULA') } }, 'Leerlo'))),
        d.game === 'minecraft' && h('label.check', offline, h('span', ' Permitir cuentas no premium (Battly, TLauncher…)')),
        h('label.check', share, h('span', ' Abrirlo a mi sala al encenderlo (te lo preguntaré una vez)')),
        h('details', { dataset: { srvAdv: '1' } },
          h('summary', 'Avanzado'),
          d.game && g && h('label.field', 'Puerto', port),
          !d.game && h('div.row', h('span.muted', 'Protocolos:'), proto('tcp'), proto('udp')),
          d.game && g && g.protos.length > 0 && h('div.row', h('span.muted', 'Protocolos:'), proto('tcp'), proto('udp')),
          h('div.row', jar && h('label.field', { style: { flex: '1' } }, 'Memoria', ram), d.game === 'minecraft' && h('label.field', { style: { flex: '1' } }, 'Jugadores como máximo', maxp)),
          h('label.field', 'Argumentos extra', args, h('span.muted.srv-note', ' Si escribes alguno, te preguntaré antes de arrancar para que veas la orden completa.')))),
      h('div.modal-foot', h('button.btn.secondary', { onclick: close }, 'Cancelar'), go))
    sync()
  }
  build()
}

export const _test = { GS }
