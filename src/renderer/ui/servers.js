// «Tus servidores» dentro de «Jugar juntos»: Pchat enciende, vigila y apaga el servidor de CUALQUIER juego y lo abre a tu sala. Hay dos caminos
// para tenerlo: traer la carpeta del servidor (cualquier juego) o, solo en Minecraft, que Pchat lo instale (servidor oficial de Mojang y, si falta,
// su Java: src/core/gameinstall.js). Esta pantalla solo PIDE (src/main/gamemain.js hace el trabajo): la carpeta y el archivo los eliges con el
// diálogo del sistema, y abrirlo a la sala lo confirma la ventana propia del proceso principal, una sola vez por servidor; aquí no hay forma de
// dar nada por hecho. El aspecto sigue el de un panel de servidor (estado en una franja de color y un botón grande), en versión simple.
import { h, fmtBytes } from '../util.js'
import { oi } from '../ownicons.js'
import { gameIcon } from '../gameicons.js'
import { state } from '../state.js'
import { layer, toast } from './overlays.js'
import { play } from '../sounds.js'
import { rotLine } from '../serverlogic.js'

export const fail = (e) => toast(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 9000)
export const GS = { games: [], servers: [], rotKnown: [], sys: { ramDefaultMb: 2048, totalMemMb: 8192 }, roomId: null, install: null }
export const nav = { id: null } // servidor cuyo panel está abierto (null = la lista)
const hooks = { redraw: null, log: null }
let timer = null

export const onServersChange = (fn) => { hooks.redraw = fn }
/** El panel de un servidor pide enterarse cuando la consola tiene líneas nuevas (sin esperar al refresco general). */
export const onServerLog = (fn) => { hooks.log = fn }
const redraw = () => hooks.redraw?.()

export async function refreshServers() {
  try { Object.assign(GS, await window.humble.gsState()) } catch { return }
  redraw()
}
export const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refreshServers, 120) }

/** Puertos de los servidores que monta Pchat y que ya están abiertos a la sala (su tarjeta ya lo cuenta: no se repiten en «Lo que compartes»). */
export const managedSharedPorts = () => new Set(GS.servers.filter((s) => s.shared).map((s) => s.port))

/** Para la barra lateral: cuántos servidores propios hay encendidos. */
export const serversInfo = () => ({ on: GS.servers.filter((s) => s.status === 'running' || s.status === 'starting').length, total: GS.servers.length })

/** Novedades del proceso principal. */
export function onServerEvent(ev) {
  if (!ev || typeof ev !== 'object') return
  if (ev.kind === 'log') return hooks.log?.(ev.id)
  if (ev.kind === 'ready') {
    toast(`«${ev.name}» ya está encendido.`, 'ok', 6000)
    if (state.notify.sounds) play('message')
  } else if (ev.kind === 'error') toast(`«${ev.name}»: ${ev.error || 'se ha parado.'}`, 'warn', 12000)
  else if (ev.kind === 'shared') toast(`Tus amigos ya pueden entrar a «${ev.name}»: les sale «Unirme».`, 'ok', 8000)
  else if (ev.kind === 'autostop') toast(`«${ev.name}» se ha apagado solo: llevaba un rato sin nadie.`, 'info', 9000)
  else if (ev.kind === 'schedstart') toast(`Es la hora: enciendo «${ev.name}» como tenías programado.`, 'info', 9000)
  else if (ev.kind === 'schedstop') toast(`«${ev.name}» se apaga: ha terminado su horario.`, 'info', 9000)
  else if (ev.kind === 'restarting') toast(`«${ev.name}» se había caído: lo estoy encendiendo otra vez.`, 'warn', 9000)
  else if (ev.kind === 'rot') {
    if (ev.what === 'hosting') toast(`Te ha tocado alojar «${ev.name}»: tus amigos ya pueden entrar.`, 'ok', 8000)
    else if (ev.what === 'synced') toast(`Ya tienes el mundo de «${ev.name}»: podrás alojarlo cuando te toque.`, 'ok', 7000)
    else if (ev.what === 'conflict') toast(`Otra persona ha tomado el turno de «${ev.name}» a la vez que tú: se apaga el tuyo y te pones al día con el suyo (lo tuyo queda en una copia «previa»).`, 'warn', 14000)
    else if (ev.what === 'error') toast(`«${ev.name}»: ${ev.error || 'no se pudo alojar.'}`, 'warn', 12000)
  } else if (ev.kind === 'restored') toast(`«${ev.name}» ha vuelto a como estaba en la copia.`, 'ok', 8000)
  else if (ev.kind === 'backup' && ev.auto && ev.ok === false) toast(`No se pudo hacer la copia automática de «${ev.name}»: ${ev.error || 'error'}`, 'warn', 12000)
  refreshSoon()
}

export const STATUS = {
  starting: ['busy', 'Arrancando…'], running: ['on', 'Encendido'], stopping: ['busy', 'Apagando…'], stopped: ['', 'Apagado'], error: ['bad', 'Con problemas']
}
const KIND = { jar: 'Java', script: 'script', exe: 'programa' }
const SHORT = { source: 'Counter-Strike, GMod…', dst: 'Don\'t Starve', zomboid: 'Zomboid' }
export const shortName = (g) => SHORT[g.id] || g.name

/** El juego del catálogo que corresponde a un puerto (para ponerle su emblema a lo que ofrece un amigo). */
export function gameByPort(port, name = '') {
  const g = GS.games.find((x) => x.port === port) || GS.games.find((x) => name && name.toLowerCase().includes(x.name.toLowerCase()))
  return g || null
}

export const addrOf = (s) => `localhost:${s.port}`

export function copy(text) { navigator.clipboard?.writeText(text).then(() => toast('Copiado: ' + text, 'ok', 2500)).catch(() => {}) }

/** Ejecuta una acción de la persona: un fallo sale como aviso y la vista se refresca siempre. */
export async function act(fn) { try { await fn() } catch (e) { fail(e) } refreshServers() }

export const sw = (on, attrs, onclick) => h('button.switch' + (on ? '.on' : ''), { type: 'button', role: 'switch', 'aria-checked': String(!!on), ...attrs, onclick }, h('span.knob'))

export const openPanel = (id) => { nav.id = id; redraw() }

/** Una tarjeta de la lista: el estado de un vistazo, encender/apagar y la puerta al panel completo. */
function card(s) {
  const [kind, label] = STATUS[s.status] || ['', s.status]
  const on = s.status === 'running'
  const idle = s.status === 'stopped' || s.status === 'error'
  const players = on ? s.players : []
  const open = s.open && !s.roomGone
  const btn = idle
    ? h('button.svc-btn.go', { type: 'button', dataset: { srvStart: s.id }, onclick: (e) => { e.stopPropagation(); e.currentTarget.disabled = true; act(() => window.humble.gsStart(s.id)) } }, oi('power', 16), s.status === 'error' ? 'Reintentar' : 'Encender')
    : h('button.svc-btn.stop', { type: 'button', dataset: { srvStop: s.id }, disabled: s.status === 'stopping' || undefined, onclick: (e) => { e.stopPropagation(); e.currentTarget.disabled = true; act(() => window.humble.gsStop(s.id)) } }, oi('stop', 15), on ? 'Apagar' : s.status === 'stopping' ? 'Apagando…' : 'Parar')
  return h('div.svc.' + (kind || 'off'), {
    dataset: { server: s.id, status: s.status }, tabIndex: 0, role: 'button', 'aria-label': `Administrar «${s.name}»`,
    onclick: (e) => { if (!e.target.closest('button,.switch,code')) openPanel(s.id) },
    onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); openPanel(s.id) } }
  },
  h('div.svc-top', gameIcon(s.game || 'other', 50), h('div.svc-id', h('div.svc-name', { title: s.name }, s.name), h('div.svc-meta', h('span.pill.' + (kind || 'off'), h('i'), label), h('span.svc-sub', s.gameName)))),
  h('div.svc-body',
    s.status === 'starting' && [h('div.srv-bar.indet', h('i')), h('div.svc-hint', 'Algunos juegos tardan un minuto o más en arrancar.')],
    s.status === 'error' && h('div.alert.bad', oi('warn', 16), h('span', s.error || 'Algo ha fallado.')),
    on && h('div.srv-join', h('code', addrOf(s)), h('button.mini', { type: 'button', onclick: () => copy(addrOf(s)) }, oi('copy', 14), 'Copiar')),
    on && h('div.svc-count', h('b', String(s.online ?? players.length)), s.max ? h('span', ` de ${s.max} jugadores`) : h('span', s.online === 1 ? ' jugador' : ' jugadores'),
      players.length > 0 && h('div.svc-who', ...players.slice(0, 6).map((n) => h('span.svc-chip', n)), players.length > 6 && h('span.svc-hint', `y ${players.length - 6} más`))),
    on && s.shared && h('div.svc-share', { dataset: { shared: s.id } }, oi('check', 14), `Abierto a «${s.roomName}»: tus amigos entran con «Unirme».`),
    on && !s.shared && s.shareError && h('div.svc-hint.bad', 'No se pudo abrir a la sala: ' + s.shareError),
    on && !s.shared && !s.shareError && open && h('div.svc-hint', 'Abriéndolo a la sala…'),
    idle && s.status !== 'error' && !s.rot?.on && h('div.svc-hint', s.backups?.count ? `${s.backups.count} ${s.backups.count === 1 ? 'copia' : 'copias'} de seguridad` : 'Apagado. Enciéndelo cuando quieras jugar.'),
    s.rot?.on && h('div.svc-turns', { dataset: { rotCardLine: s.id } }, oi('turns', 14), h('span', 'Por turnos · ' + rotLine(s))),
    s.roomGone && h('div.alert', oi('warn', 16), h('span', 'La sala de este servidor ya no está: no se puede abrir a nadie.'))),
  h('div.svc-foot', btn, h('span.grow'), h('button.svc-btn', { type: 'button', dataset: { srvManage: s.id }, onclick: () => openPanel(s.id) }, oi('sliders', 15), 'Administrar')))
}

/** Servidores por turnos que anuncian las salas y que todavía no puedo alojar. */
function rotKnownCards() {
  if (!GS.rotKnown?.length) return null
  return h('div.svc-rotk', { dataset: { rotKnown: '1' } },
    h('div.svc-rotk-h', oi('turns', 16), h('span', 'Servidores de la sala por turnos')),
    h('p.muted.svc-rotk-p', 'Tus amigos los alojan por turnos. Si quieres poder encenderlos tú también, elige la carpeta de ese servidor en tu equipo: recibirá el mundo.'),
    ...GS.rotKnown.map((k) => h('div.svc-rot', { dataset: { rotAnn: k.sid } },
      gameIcon(k.game, 40),
      h('div.grow', h('div.svc-name', k.name), h('div.svc-hint', `${GS.games.find((g) => g.id === k.game)?.name || k.game} · ${k.from.map((f) => f.name).slice(0, 2).join(', ') || 'tus amigos'}${k.size ? ' · ' + fmtBytes(k.size) : ''}`)),
      h('button.btn.secondary.small', { type: 'button', dataset: { rotJoin: k.sid }, onclick: () => openRotJoin(k) }, oi('turns', 14), 'Poder alojarlo'))))
}

/** Los servidores de «Tus servidores» (y, si no hay ninguno, la invitación a crear uno). */
export function serversSection() {
  const known = rotKnownCards()
  return h('div', ...[serversOwn(), known].filter(Boolean))
}

function serversOwn() {
  const newBtn = (cls = 'btn.green.big', text = 'Crear mi servidor') => h('button.' + cls, { type: 'button', dataset: { srvNew: '1' }, onclick: () => openCreate() }, oi('plus', 18), text)
  if (!GS.servers.length) {
    return h('div.svc-empty', { dataset: { srvEmpty: '1' } },
      h('div.svc-empty-icons', ...['minecraft', 'terraria', 'valheim', 'factorio'].map((g) => gameIcon(g, 48))),
      h('h3', 'Enciende tu servidor desde Pchat'),
      h('p', 'Minecraft, Terraria, Valheim… Pchat lo enciende, lo apaga, hace copias de seguridad y lo abre a tu sala. Puedes dejar que lo instale por ti (Minecraft) o usar la carpeta del servidor que ya tengas.'),
      newBtn())
  }
  return h('div.svc-grid', ...GS.servers.map(card),
    GS.servers.length < 5 && h('button.svc.add', { type: 'button', dataset: { srvNew: '1' }, onclick: () => openCreate() }, oi('plus', 30), 'Añadir otro servidor'))
}

// ───────────── Crear: asistente ─────────────
const modalShell = () => {
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  return { el, close }
}

/** Paso 1: ¿qué juego? Paso 2: ¿lo instalo yo o ya tienes la carpeta? Paso 3 (solo instalar): progreso. Después, el formulario corto. */
export function openCreate() {
  if (document.querySelector('[data-srv-wizard],[data-srv-create]')) return
  const { el, close } = modalShell()
  const box = h('div.modal.wz', { dataset: { srvWizard: '1' } })
  el.append(box)
  let game = null // id del juego elegido ('other' = no está en la lista)
  let version = ''
  let versions = null
  let installing = false

  const chooseGame = () => {
    box.replaceChildren(
      h('div.modal-body',
        h('h2', '¿Qué servidor quieres crear?'),
        h('div.wz-grid', ...GS.games.map((g) => h('button.wz-game', { dataset: { wzGame: g.id }, onclick: () => { game = g.id; chooseWay() } }, gameIcon(g.id, 56), h('span', shortName(g)))),
          h('button.wz-game', { dataset: { wzGame: 'other' }, onclick: () => { game = 'other'; chooseWay() } }, gameIcon('other', 56), h('span', 'Otro juego')))),
      h('div.modal-foot', h('button.btn.secondary', { onclick: close }, 'Cancelar')))
  }

  const pickFolder = async () => {
    let view
    try { view = await window.humble.gsPick() } catch (e) { return fail(e) }
    if (!view) return
    close()
    showCreate(view, game)
  }

  const loadVersions = async () => {
    if (versions) return versions
    try { versions = await window.humble.gsVersions(); version = versions.latest } catch (e) { fail(e); versions = null }
    return versions
  }

  const chooseWay = () => {
    const g = GS.games.find((x) => x.id === game)
    const canAuto = game === 'minecraft'
    const way = (cls, ico, title, text, attrs, onclick) => h('button.wz-way' + cls, { ...attrs, onclick }, h('div.wz-way-ico', oi(ico, 22)), h('div', h('div.wz-way-t', title), h('div.wz-way-s', text)))
    box.replaceChildren(
      h('div.modal-body',
        h('div.wz-head', gameIcon(game, 48), h('div', h('h2', g ? g.name : 'Otro juego'), h('p.muted', 'Elige cómo quieres tener el servidor.'))),
        canAuto && way('.rec', 'cloud', 'Instalarlo por mí', 'Pchat descarga el servidor oficial de Minecraft (y Java si te falta) y lo deja listo. Unos 60 MB.', { dataset: { wzAuto: '1' } }, installStep),
        way('', 'folder', 'Ya tengo la carpeta del servidor', game === 'other' ? 'Elige la carpeta y Pchat averigua cómo arrancarlo.' : 'Elígela y Pchat reconoce el juego y cómo arrancarlo.', { dataset: { wzFolder: '1' } }, pickFolder),
        !canAuto && h('p.muted.wz-note', 'La instalación automática solo está para Minecraft. Para este juego trae tú el servidor y Pchat se encarga del resto.')),
      h('div.modal-foot', h('button.btn.secondary', { onclick: chooseGame }, 'Atrás')))
  }

  const installStep = async () => {
    const v = await loadVersions()
    if (!v) return
    box.replaceChildren(
      h('div.modal-body',
        h('div.wz-head', gameIcon('minecraft', 48), h('div', h('h2', 'Instalar Minecraft'), h('p.muted', 'Pchat descarga el servidor oficial de Mojang y comprueba que está intacto.'))),
        h('label.field', 'Versión', h('select', { dataset: { wzVersion: '1' }, onchange: (e) => { version = e.target.value } },
          ...v.versions.map((x) => h('option', { value: x.id, selected: x.id === version }, x.id + (x.id === v.latest ? ' (la última)' : ''))))),
        h('p.muted.wz-note', 'Al instalar descargas el servidor de Minecraft de Mojang. Antes de encenderlo te pediré aceptar su EULA.')),
      h('div.modal-foot', h('button.btn.secondary', { onclick: chooseWay }, 'Atrás'), h('button.btn.green', { dataset: { wzInstall: '1' }, onclick: runInstall }, 'Instalar')))
  }

  const runInstall = async () => {
    installing = true
    const bar = h('div.srv-bar', h('i', { style: { width: '2%' } }))
    const txt = h('div.wz-step', 'Preparando…')
    const STEP = { meta: 'Consultando a Mojang…', server: 'Descargando el servidor de Minecraft…', 'java-meta': 'Buscando Java…', java: 'Descargando Java…' }
    box.replaceChildren(
      h('div.modal-body',
        h('div.wz-head', gameIcon('minecraft', 48), h('div', h('h2', `Instalando Minecraft ${version}`), txt)),
        bar),
      h('div.modal-foot', h('button.btn.secondary', { dataset: { wzCancel: '1' }, onclick: () => { window.humble.gsInstallCancel().catch(() => {}) } }, 'Cancelar')))
    const poll = setInterval(async () => {
      await refreshServers()
      const i = GS.install
      if (i) { bar.firstChild.style.width = Math.max(2, i.pct) + '%'; txt.textContent = (STEP[i.step] || 'Instalando…') + ` ${i.pct} %` }
    }, 400)
    try {
      const view = await window.humble.gsInstall({ game: 'minecraft', version })
      clearInterval(poll)
      installing = false
      close()
      showCreate(view, 'minecraft')
    } catch (e) {
      clearInterval(poll)
      installing = false
      if (!/Cancelado/.test(String(e?.message))) fail(e)
      if (document.body.contains(box)) installStep()
    }
  }

  chooseGame()
}

// ───────────── Poder alojar un servidor por turnos ─────────────
/** Elige la carpeta de ESE servidor en este equipo (diálogo del sistema) y pide ser candidato. La confirmación final la da la ventana del proceso principal. */
async function openRotJoin(k) {
  if (document.querySelector('[data-rot-join-box]')) return
  let view
  try { view = await window.humble.gsPick() } catch (e) { return fail(e) }
  if (!view) return
  const gname = GS.games.find((g) => g.id === k.game)?.name || k.game
  if (view.game?.id !== k.game) return toast(`Esa carpeta no parece de ${gname}: elige la carpeta del servidor de ${gname} de tu equipo.`, 'warn', 9000)
  const { el, close } = modalShell()
  const box = h('div.modal.srv-create', { dataset: { rotJoinBox: '1' } })
  el.append(box)
  const d = { cand: 0, eula: false }
  const needEula = () => k.game === 'minecraft' && !view.eula
  const go = h('button.btn.green', { dataset: { go: 'rotJoin' }, onclick: async () => {
    go.disabled = true
    try {
      await window.humble.gsRotJoin({ room: k.room, sid: k.sid, pick: view.pick, cand: d.cand, eula: d.eula || view.eula })
      close()
      toast(`Listo: podrás alojar «${k.name}» cuando te toque.`, 'ok', 7000)
    } catch (e) { if (!/Cancelado/.test(String(e?.message))) fail(e); go.disabled = false }
    refreshServers()
  } }, 'Continuar')
  const sync = () => { go.disabled = needEula() && !d.eula }
  const cand = h('select', { dataset: { f: 'rotFile' }, onchange: (e) => { d.cand = Number(e.target.value) } }, ...view.candidates.map((c) => h('option', { value: c.n }, `${c.rel} (${KIND[c.kind] || c.kind})`)))
  const eula = h('input', { type: 'checkbox', dataset: { f: 'rotEula' }, onchange: (e) => { d.eula = e.target.checked; sync() } })
  box.replaceChildren(
    h('div.modal-body',
      h('div.sc-head', gameIcon(k.game, 52), h('div', h('h2', `Poder alojar «${k.name}»`), h('p.muted', `Carpeta elegida: «${view.folder}».`))),
      view.candidates.length ? h('label.field', 'Se arranca con', cand) : h('div.alert', oi('warn', 16), h('span', 'No encuentro cómo se arranca ese servidor: vuelve a intentarlo desde «Crear mi servidor» y elige el archivo.')),
      needEula() && h('label.sc-opt', eula, h('div', h('div.sc-t', 'Acepto el EULA de Minecraft.'))),
      h('p.muted.wz-note', 'El mundo que haya en esa carpeta se sustituirá por el de la sala (antes se guarda una copia «previa»). Te lo confirmo en la siguiente ventana.')),
    h('div.modal-foot', h('button.btn.secondary', { onclick: close }, 'Cancelar'), go))
  sync()
  go.disabled = !view.candidates.length || (needEula() && !d.eula)
}

// ───────────── Crear: el formulario corto ─────────────
/** Pide la carpeta con el diálogo del sistema (camino «ya tengo la carpeta» sin asistente; lo usan las pruebas y el atajo de la tarjeta de juego detectado). */
export async function openCreateFromFolder() {
  if (document.querySelector('[data-srv-create]')) return
  let view
  try { view = await window.humble.gsPick() } catch (e) { return fail(e) }
  if (view) showCreate(view, null)
}

function showCreate(first, chosen) {
  let view = first
  const gameId = view.game?.id ?? (chosen && chosen !== 'other' ? chosen : '')
  const gcat = GS.games.find((x) => x.id === gameId)
  const d = {
    cand: 0, game: gameId, name: (gcat ? `${gcat.name} de ${state.me.name}` : `Servidor de ${state.me.name}`).slice(0, 40),
    port: view.mc?.port ?? view.game?.port ?? gcat?.port ?? '', protos: view.game?.protos ?? gcat?.protos ?? ['tcp'], portEdited: false, eula: false, offline: view.mc?.offline ?? false, share: true,
    ramMb: GS.sys.ramDefaultMb, maxPlayers: view.mc?.maxPlayers ?? 10, args: ''
  }
  const { el, close } = modalShell()
  const box = h('div.modal.srv-create', { dataset: { srvCreate: '1' } })
  el.append(box)

  const gameInfo = () => GS.games.find((g) => g.id === d.game) || null
  const needEula = () => d.game === 'minecraft' && !view.eula
  const portOk = () => Number.isInteger(Number(d.port)) && Number(d.port) >= 1024 && Number(d.port) <= 65535
  const valid = () => !!d.name.trim() && view.candidates.length > 0 && portOk() && (!needEula() || d.eula)
  const go = h('button.btn.green', { dataset: { go: 'srvCreate' }, onclick: async () => {
    go.disabled = true
    go.textContent = 'Añadiendo…'
    try {
      await window.humble.gsCreate({
        pick: view.pick, cand: d.cand, game: d.game, name: d.name, port: Number(d.port), protos: d.protos, args: d.args, share: d.share,
        eula: d.eula || view.eula, offline: d.game === 'minecraft' ? d.offline : undefined, ramMb: d.ramMb, maxPlayers: gameInfo()?.maxPlayers ? d.maxPlayers : undefined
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
      if (!d.portEdited) { d.port = (d.game === 'minecraft' && view.mc?.port) || gi?.port || d.port }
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
    const opt = (input, title, text) => h('label.sc-opt', input, h('div', h('div.sc-t', title), text && h('div.sc-s', text)))

    box.replaceChildren(
      h('div.modal-body',
        h('div.sc-head', gameIcon(d.game || 'other', 52),
          h('div', h('h2', view.installed ? `Minecraft ${view.installed.version}` : view.game ? `Servidor de ${view.game.name}` : gcat ? `Servidor de ${gcat.name}` : 'Servidor propio'),
            h('p.muted', { dataset: { srvFolder: '1' } }, view.installed ? 'Instalado por Pchat. Solo falta ponerle nombre.' : view.game ? `Reconocido en «${view.folder}».` : `No he reconocido el juego de «${view.folder}»: dime cuál es abajo.`))),
        view.candidates.length
          ? h('label.field', 'Se arranca con', h('div.row', cand, h('button.btn.secondary.small', { type: 'button', dataset: { f: 'srvPickFile' }, onclick: async () => { try { view = await window.humble.gsPickFile(view.pick); d.cand = 0; build(); sync() } catch (e) { fail(e) } } }, 'Otro archivo…')))
          : h('div.alert', { dataset: { srvNoFile: '1' } }, oi('warn', 16), h('div', 'No encuentro cómo se arranca este servidor. Elige tú el archivo (un programa, un .bat/.sh o un .jar). ',
            h('button.btn.secondary.small', { type: 'button', dataset: { f: 'srvPickFile' }, onclick: async () => { try { view = await window.humble.gsPickFile(view.pick); d.cand = 0; build(); sync() } catch (e) { fail(e) } } }, 'Elegir archivo…'))),
        view.needsJava && jar && h('div.alert', { dataset: { srvNoJava: '1' } }, oi('warn', 16), h('span', 'Este servidor es un .jar y hace falta Java, que no encuentro en tu equipo. Instálalo antes de encenderlo (por ejemplo OpenJDK 21 o más nuevo).')),
        !view.game || !g ? h('label.field', 'Juego', gameSel) : null,
        h('label.field', 'Nombre', name),
        !(d.game && g) ? h('label.field', 'Puerto del servidor', port, h('span.muted.srv-note', ' El número que usa el juego (en su configuración o en su documentación).')) : null,
        h('div.sc-opts',
          needEula() && opt(eula, h('span', 'Acepto el EULA de Minecraft. ', h('button.btn.link.small', { type: 'button', onclick: (e) => { e.preventDefault(); window.humble.openExternal(GS.games.find((x) => x.id === 'minecraft')?.eulaUrl || 'https://aka.ms/MinecraftEULA') } }, 'Leerlo'))),
          d.game === 'minecraft' && opt(offline, 'Permitir cuentas no premium', 'Para quien juega con Battly, TLauncher y similares.'),
          opt(share, 'Abrirlo a mi sala al encenderlo', 'Tus amigos entran con «Unirme». Te lo preguntaré una vez.')),
        h('details', { dataset: { srvAdv: '1' } },
          h('summary', 'Avanzado'),
          d.game && g && h('label.field', 'Puerto', port),
          !d.game && h('div.row', h('span.muted', 'Protocolos:'), proto('tcp'), proto('udp')),
          d.game && g && g.protos.length > 0 && h('div.row', h('span.muted', 'Protocolos:'), proto('tcp'), proto('udp')),
          h('div.row', jar && h('label.field', { style: { flex: '1' } }, 'Memoria', ram), g?.maxPlayers && h('label.field', { style: { flex: '1' } }, 'Jugadores como máximo', maxp)),
          h('label.field', 'Argumentos extra', args, h('span.muted.srv-note', ' Si escribes alguno, te preguntaré antes de arrancar para que veas la orden completa.')))),
      h('div.modal-foot', h('button.btn.secondary', { onclick: close }, 'Cancelar'), go))
    sync()
  }
  build()
}

export const _test = { GS }
