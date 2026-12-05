// El panel de UN servidor de «Jugar juntos» (en la línea de un panel de servidor como el de Aternos, en versión simple): Resumen, Consola,
// Jugadores, Acceso, Mundos y archivos, Copias, Opciones y Políticas. Esta pantalla solo PIDE: lo que se hace (escribir en la consola, vetar,
// copiar, restaurar, abrir a un amigo) lo valida y ejecuta el proceso principal (src/main/gamemain.js); restaurar y abrir a la sala siguen
// pasando por la ventana de confirmación propia. Nada de aquí ve rutas absolutas ni puede dar permisos.
//
// Se crea UNA vez por servidor y se ACTUALIZA en su sitio (la vista de «Jugar juntos» se refresca cada 2 s): la consola conserva su
// desplazamiento y lo que se escribe, los formularios no pierden lo tecleado y las animaciones no se reinician.
import { h, fill, avatar, colorFor, fmtBytes, fmtStamp } from '../util.js'
import { fmtDur, ago, classifyLine, withValue, toggleAllow, startAllow, backupSummary, rotLine } from '../serverlogic.js'
import { oi } from '../ownicons.js'
import { gameIcon } from '../gameicons.js'
import { state } from '../state.js'
import { toast } from './overlays.js'
import { GS, nav, STATUS, fail, copy, refreshServers, sw, addrOf, onServerLog } from './servers.js'

const api = () => window.humble

// ───────────── pequeñas ayudas ─────────────
const setText = (el, t) => { t = String(t); if (el.textContent !== t) el.textContent = t }
/** Pone el valor de un campo SIN pisar lo que la persona está tecleando. */
const setVal = (el, v) => { v = String(v); if (document.activeElement !== el && el.value !== v) el.value = v }
const setOn = (btn, on) => { btn.classList.toggle('on', !!on); btn.setAttribute('aria-checked', String(!!on)) }
const sig = (x) => JSON.stringify(x)
/** Pone el valor de un select; si no está entre sus opciones, la añade (nunca queda en blanco). */
function setSel(sel, v, label) {
  if (document.activeElement === sel) return
  if (!sel.querySelector(`option[value="${v}"]`)) {
    const vals = withValue([...sel.options].map((o) => Number(o.value)), v)
    sel.replaceChildren(...vals.map((n) => h('option', { value: String(n) }, label(n))))
  }
  if (sel.value !== String(v)) sel.value = String(v)
}
const running = (s) => s.status === 'running'
const idle = (s) => s.status === 'stopped' || s.status === 'error'

const empty = (icon, text) => h('div.ws-empty', h('div.ws-ico', oi(icon, 22)), h('div', text))
const heading = (icon, text, ...more) => h('div.ws-h', oi(icon, 16), h('span', text), h('span.grow'), ...more)
const card = (attrs, ...kids) => h('section.ws-card', attrs, ...kids)
const opt = (title, hint, ctrl) => h('div.ws-opt', h('div.grow', h('div.t', title), hint && h('div.s', hint)), ctrl)

/** Un botón que pide confirmación con un segundo clic (para lo que no se puede deshacer: vetar, borrar una copia). */
function twoStep(label, armedLabel, icon, cls, attrs, run) {
  let t = null
  const b = h('button.mini.' + cls, { type: 'button', ...attrs }, oi(icon, 14), h('span', label))
  const reset = () => { clearTimeout(t); b.classList.remove('arm'); b.lastChild.textContent = label }
  b.addEventListener('click', () => {
    if (b.classList.contains('arm')) { reset(); run(); return }
    b.classList.add('arm'); b.lastChild.textContent = armedLabel
    t = setTimeout(reset, 4000)
  })
  return b
}

// ───────────── el espacio de trabajo ─────────────
let WS = null

/** El panel abierto (el mismo elemento en cada llamada) o null si se está viendo la lista. */
export function serverWorkspace() {
  const s = GS.servers.find((x) => x.id === nav.id)
  if (!s) { closeWorkspace(); return null }
  if (!WS || WS.id !== s.id) { WS?.dispose(); WS = buildWorkspace(s) }
  WS.update(s)
  return WS.el
}

export function closeWorkspace() { WS?.dispose(); WS = null; nav.id = null }

// la consola se entera de las líneas nuevas sin esperar al refresco general
onServerLog((id) => { if (WS && WS.id === id && WS.tab === 'consola') WS.panes.get('consola')?.poke?.() })

const TABS = [
  { id: 'resumen', label: 'Resumen', icon: 'pulse', make: paneSummary },
  { id: 'consola', label: 'Consola', icon: 'terminal', make: paneConsole },
  { id: 'jugadores', label: 'Jugadores', icon: 'users', make: panePlayers, when: (s) => s.caps.players },
  { id: 'acceso', label: 'Acceso', icon: 'shield', make: paneAccess },
  { id: 'archivos', label: 'Mundos y archivos', icon: 'folder', make: paneFiles },
  { id: 'copias', label: 'Copias', icon: 'archive', make: paneBackups },
  { id: 'opciones', label: 'Opciones', icon: 'sliders', make: paneOptions },
  { id: 'politicas', label: 'Políticas', icon: 'clock', make: panePolicies, when: (s) => !s.rot?.on },
  { id: 'alojamiento', label: 'Alojamiento', icon: 'turns', make: paneRot, when: (s) => s.caps.rot }
]

function buildWorkspace(s0) {
  const W = { id: s0.id, s: s0, tab: 'resumen', dead: false, panes: new Map(), busy: false }
  const id = s0.id
  const ctx = {
    id, get s() { return W.s }, alive: () => !W.dead, go: (t) => select(t),
    async backupNow() {
      try {
        const r = await api().gsBackupCreate(id)
        toast(`Copia hecha (${fmtBytes(r?.size || 0)}).`, 'ok', 5000)
      } catch (e) { fail(e) }
      refreshServers()
    }
  }

  // cabecera: volver, nombre, estado y los botones grandes
  const pill = h('span.pill', h('i'), h('span'))
  const nameEl = h('div.ws-name')
  const subEl = h('div.ws-sub')
  const run = (fn) => async (e) => {
    if (W.busy) return
    W.busy = true
    e.currentTarget.disabled = true
    try { await fn() } catch (err) { fail(err) }
    W.busy = false
    refreshServers()
  }
  const bStart = h('button.ws-act.go', { type: 'button', dataset: { srvStart: id }, onclick: run(() => api().gsStart(id)) }, oi('power', 18), h('span', 'Encender'))
  const bRestart = h('button.ws-act', { type: 'button', dataset: { srvRestart: id }, onclick: run(async () => { await api().gsStop(id); await api().gsStart(id) }) }, oi('restart', 18), h('span', 'Reiniciar'))
  const bStop = h('button.ws-act.stop', { type: 'button', dataset: { srvStop: id }, onclick: run(() => api().gsStop(id)) }, oi('stop', 16), h('span', 'Apagar'))
  const head = h('div.ws-head',
    h('button.ws-back', { type: 'button', dataset: { wsBack: '1' }, onclick: () => { closeWorkspace(); refreshServers() } }, oi('back', 18), 'Servidores'),
    h('div.ws-title', gameIcon(s0.game || 'other', 44), h('div', { style: { minWidth: '0' } }, nameEl, subEl), pill),
    h('div.ws-acts', bStart, bRestart, bStop))

  const rail = h('nav.ws-rail', { role: 'tablist', 'aria-label': 'Secciones del servidor' })
  const stage = h('div.ws-stage')
  const tabBtns = new Map()
  for (const t of TABS) {
    const n = h('span.n')
    const b = h('button.ws-tab', { type: 'button', role: 'tab', dataset: { wsTab: t.id }, onclick: () => select(t.id) }, oi(t.icon, 18), h('span', t.label), n)
    tabBtns.set(t.id, { b, n })
    rail.append(b)
  }
  const el = h('div.ws', { dataset: { wsServer: id } }, head, h('div.ws-main', rail, stage))

  function select(tab) {
    const def = TABS.find((x) => x.id === tab)
    if (!def || (def.when && !def.when(W.s))) tab = 'resumen'
    W.tab = tab
    for (const [k, { b }] of tabBtns) { b.classList.toggle('on', k === tab); b.setAttribute('aria-selected', String(k === tab)) }
    if (!W.panes.has(tab)) {
      const p = TABS.find((x) => x.id === tab).make(ctx)
      p.el.dataset.wsPane = tab
      p.el.hidden = true
      W.panes.set(tab, p)
      stage.append(p.el)
    }
    for (const [k, p] of W.panes) p.el.hidden = k !== tab
    const p = W.panes.get(tab)
    p.update(W.s)
    p.activate?.()
  }

  W.update = (s) => {
    W.s = s
    const [kind, label] = STATUS[s.status] || ['', s.status]
    el.className = 'ws ' + (kind || 'off')
    pill.className = 'pill ' + (kind || 'off')
    setText(pill.lastChild, label)
    setText(nameEl, s.name); setText(subEl, [s.gameName, s.dir ? s.dir.split(/[\\/]/).filter(Boolean).pop() : null].filter(Boolean).join(' · '))
    bStart.hidden = !idle(s); bRestart.hidden = !running(s) || !!s.rot?.on; bStop.hidden = idle(s)
    if (!W.busy) { bStart.disabled = false; bRestart.disabled = false; bStop.disabled = s.status === 'stopping' }
    setText(bStart.lastChild, s.rot?.on ? 'Encender para jugar' : s.status === 'error' ? 'Reintentar' : 'Encender')
    setText(bStop.lastChild, s.rot?.on && running(s) ? 'Pasar el turno' : running(s) ? 'Apagar' : s.status === 'stopping' ? 'Apagando…' : 'Parar')
    for (const t of TABS) tabBtns.get(t.id).b.hidden = !!(t.when && !t.when(s))
    setText(tabBtns.get('jugadores').n, running(s) && s.caps.players ? (s.online ?? s.players.length) || '' : '')
    setText(tabBtns.get('copias').n, s.backups?.count || '')
    const cur = TABS.find((x) => x.id === W.tab)
    if (cur.when && !cur.when(s)) return select('resumen')
    W.panes.get(W.tab)?.update(s)
  }
  W.dispose = () => { W.dead = true; for (const p of W.panes.values()) p.dispose?.() }
  W.el = el
  select('resumen')
  W.update(s0)
  return W
}

// ───────────── Resumen ─────────────
function paneSummary(ctx) {
  const big = h('div.big'); const sub = h('div.sub')
  const dot = h('span.pill', h('i'), h('span'))
  const bar = h('div.srv-bar.indet', { hidden: true }, h('i'))
  const err = h('div.alert.bad', { hidden: true }, oi('warn', 16), h('span'))
  const tile = (icon, k) => { const v = h('div.v'); const s = h('div.s'); return { el: h('div.ws-tile', h('div.k', oi(icon, 15), k), v, s), v, s } }
  const tPl = tile('users', 'Jugadores'); const tUp = tile('clock', 'Encendido'); const tBk = tile('archive', 'Copias'); const tPort = tile('globe', 'Puerto')
  const code = h('code'); const tip = h('div.s', { style: { color: 'var(--text-muted)', fontSize: '13px', marginTop: '8px' } })
  const addr = h('div.ws-addr', code, h('button.mini', { type: 'button', onclick: () => copy(addrOf(ctx.s)) }, oi('copy', 14), 'Copiar'))
  const addrOff = h('div.s', { style: { color: 'var(--text-muted)' } }, 'Enciende el servidor para ver la dirección con la que jugar.')
  const share = sw(false, { dataset: { srvOpen: ctx.id }, 'aria-label': 'Abrir a la sala' }, () => api().gsOpen(ctx.id, !ctx.s.open).catch(fail).then(refreshServers))
  const shTitle = h('div.t', { style: { color: 'var(--text-head)', fontWeight: '600' } }); const shHint = h('div.s', { style: { color: 'var(--text-muted)', fontSize: '13px', marginTop: '2px' } })
  const peers = h('div'); const gone = h('div.alert', { hidden: true }, oi('warn', 16), h('span', 'La sala de este servidor ya no está: no se puede abrir a nadie.'))
  const roomCard = card(null, heading('globe', 'Tu sala'),
    h('div', { style: { display: 'flex', gap: '12px', alignItems: 'flex-start' } }, share, h('div', shTitle, shHint)), peers, gone,
    h('div', { style: { marginTop: '12px' } }, h('button.mini', { type: 'button', onclick: () => ctx.go('acceso') }, oi('shield', 14), 'Elegir quién puede entrar')))
  const el = h('div.ws-pane',
    h('div.ws-state', dot, h('div.grow', big, sub, bar)),
    err, h('div.ws-tiles', tPl.el, tUp.el, tBk.el, tPort.el),
    h('div.ws-cols',
      card(null, heading('play', 'Para jugar tú'), addr, addrOff, tip),
      roomCard),
    card(null, heading('bolt', 'Acciones rápidas'),
      h('div.ws-quick',
        h('button.mini', { type: 'button', onclick: () => ctx.go('consola') }, oi('terminal', 14), 'Abrir la consola'),
        h('button.mini', { type: 'button', dataset: { wsBackupNow: '1' }, onclick: () => ctx.backupNow() }, oi('archive', 14), 'Hacer una copia ahora'),
        h('button.mini', { type: 'button', onclick: () => api().gsFolder(ctx.id).catch(fail) }, oi('folder', 14), 'Abrir la carpeta'))))
  let lastPeers = ''
  return {
    el,
    update(s) {
      const [kind, label] = STATUS[s.status] || ['', s.status]
      const on = running(s)
      dot.className = 'pill ' + (kind || 'off'); setText(dot.lastChild, label)
      setText(big, on ? 'Tu servidor está encendido' : s.status === 'starting' ? 'Arrancando…' : s.status === 'stopping' ? 'Apagando…' : s.status === 'error' ? 'Algo ha fallado' : 'Tu servidor está apagado')
      setText(sub, on && s.startedAt ? `Lleva ${fmtDur(Date.now() - s.startedAt)} encendido.` : s.status === 'starting' ? 'Algunos juegos tardan un minuto o más en arrancar.' : s.note || (idle(s) ? 'Enciéndelo cuando quieras jugar.' : ''))
      bar.hidden = s.status !== 'starting'
      err.hidden = s.status !== 'error'; setText(err.lastChild, s.error || 'Algo ha fallado.')
      const counts = s.caps.count || s.players.length > 0
      const n = s.caps.count ? (s.online ?? s.players.length) : s.players.length
      tPl.v.replaceChildren(String(on && counts ? n : '—'), on && counts && s.max ? h('small', ` / ${s.max}`) : '')
      setText(tPl.s, !on ? 'Apagado' : !counts ? 'Este juego no cuenta jugadores' : s.players.length ? s.players.slice(0, 3).join(', ') + (s.players.length > 3 ? '…' : '') : 'Nadie dentro todavía')
      setText(tUp.v, on && s.startedAt ? fmtDur(Date.now() - s.startedAt, true) : '—'); setText(tUp.s, on && s.startedAt ? 'desde las ' + new Date(s.startedAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : 'Apagado')
      setText(tBk.v, String(s.backups?.count || 0)); setText(tBk.s, s.backups?.last ? 'La última, ' + ago(s.backups.last) : 'Aún no hay ninguna')
      setText(tPort.v, ':' + s.port); setText(tPort.s, s.protos.join(' y ').toUpperCase() + (s.kind === 'jar' ? ` · ${(s.ramMb / 1024).toFixed(s.ramMb % 1024 ? 1 : 0)} GB` : ''))
      code.textContent = addrOf(s); addr.hidden = !on; addrOff.hidden = on
      setText(tip, on ? s.tip || 'Para jugar tú, conéctate a esa dirección.' : '')
      setOn(share, s.open); share.disabled = s.status === 'stopping' || s.roomGone
      setText(shTitle, s.open ? 'Abierto a la sala' : 'Solo para ti')
      setText(shHint, on && s.shared ? `Abierto a «${s.roomName}»: tus amigos entran con «Unirme».` : on && s.shareError ? 'No se pudo abrir a la sala: ' + s.shareError : s.open ? 'Se abrirá a tus amigos al encenderlo.' : 'Ábrelo para que entren tus amigos.')
      if (on && s.shared) shHint.dataset.shared = s.id; else delete shHint.dataset.shared
      gone.hidden = !s.roomGone
      const p = sig(s.peers)
      if (p !== lastPeers) {
        lastPeers = p
        peers.replaceChildren(s.peers.length ? h('div', { style: { marginTop: '12px' } }, h('div.ws-h', { style: { marginBottom: '6px' } }, 'Usando tu servidor por Pchat'), ...s.peers.map((x) => h('div.ws-row', { style: { marginBottom: '6px' } }, avatar(state.byId.get(x.id) || { id: x.id, name: x.name }, 30), h('div.grow', h('div.t', x.name), h('div.s', `${x.count} ${x.count === 1 ? 'conexión' : 'conexiones'}`))))) : '')
      }
    }
  }
}

// ───────────── Consola ─────────────
const MAX_LINES = 800
function lineEl(raw) {
  const { kind, text } = classifyLine(raw)
  if (kind === 'cmd') return h('div.cmd', oi('chev', 13), h('span', text))
  return h('div' + (kind ? '.' + kind : ''), text)
}

function paneConsole(ctx) {
  const out = h('div.cs-out', { dataset: { csOut: '1' }, tabIndex: 0, role: 'log', 'aria-live': 'off' })
  const input = h('input', { type: 'text', spellcheck: false, autocomplete: 'off', maxLength: 256, dataset: { csIn: '1' }, 'aria-label': 'Orden para la consola' })
  const jump = h('button.cs-jump', { type: 'button', hidden: true, onclick: () => end() }, oi('down', 14), 'Ir al final')
  const quick = h('div', { style: { display: 'contents' } })
  const cmdBtn = h('button.mini.green', { type: 'button', dataset: { csSend: '1' }, 'aria-label': 'Enviar', onclick: () => send(input.value) }, oi('send', 15), 'Enviar')
  const el = h('div.ws-pane.fill',
    h('div.cs-bar', quick, h('span.grow'),
      h('button.mini.icon-only', { type: 'button', tip: 'Copiar lo que se ve', onclick: () => { navigator.clipboard?.writeText(out.innerText).then(() => toast('Consola copiada.', 'ok', 2000)).catch(() => {}) } }, oi('copy', 15)),
      h('button.mini.icon-only', { type: 'button', tip: 'Limpiar la pantalla (no borra nada del servidor)', onclick: () => out.replaceChildren() }, oi('trash', 15))),
    h('div.cs-wrap', out, jump, h('div.cs-in', oi('chev', 16), input, cmdBtn)))
  let cur = { run: null, next: 0 }; let busy = false; let again = false; let stick = true
  const hist = []; let hi = 0; let qsig = ''
  const near = () => out.scrollHeight - out.scrollTop - out.clientHeight < 44
  const end = () => { out.scrollTop = out.scrollHeight; stick = true; jump.hidden = true }
  out.addEventListener('scroll', () => { stick = near(); jump.hidden = stick })

  async function pull() {
    if (busy) { again = true; return }
    busy = true
    try {
      const r = await api().gsLogs(ctx.id, cur.next, cur.run)
      if (!ctx.alive()) return
      if (r.reset) out.replaceChildren()
      if (r.lines.length) {
        const wasAtEnd = stick || near()
        const frag = document.createDocumentFragment()
        for (const { l } of r.lines) frag.append(lineEl(l))
        out.append(frag)
        while (out.childElementCount > MAX_LINES) out.firstElementChild.remove()
        if (wasAtEnd) end()
      }
      cur = { run: r.run, next: r.next }
    } catch { /* se reintenta en el siguiente refresco */ } finally {
      busy = false
      if (again) { again = false; pull() }
    }
  }
  async function send(text) {
    const t = String(text ?? '').trim()
    if (!t) return
    hist.push(t); if (hist.length > 60) hist.shift(); hi = hist.length
    input.value = ''
    try { await api().gsCommand(ctx.id, t) } catch (e) { fail(e); input.value = t }
    pull()
    input.focus()
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); send(input.value) } else if (e.key === 'ArrowUp' && hist.length) { e.preventDefault(); hi = Math.max(0, hi - 1); input.value = hist[hi] || '' } else if (e.key === 'ArrowDown' && hist.length) { e.preventDefault(); hi = Math.min(hist.length, hi + 1); input.value = hist[hi] || '' }
  })
  return {
    el,
    poke: pull,
    activate() { pull(); requestAnimationFrame(() => { if (stick) end() }) },
    update(s) {
      const live = s.status === 'running' || s.status === 'starting'
      input.disabled = !live; cmdBtn.disabled = !live
      input.placeholder = live ? 'Escribe una orden y pulsa Intro…' : 'Enciende el servidor para escribirle.'
      const q = sig(s.caps.quick)
      if (q !== qsig) {
        qsig = q
        quick.replaceChildren(...s.caps.quick.map((x) => h('button.cs-q', { type: 'button', dataset: { csQuick: x.id }, onclick: () => send(x.cmd) }, oi(x.icon, 15), x.label)))
      }
      for (const b of quick.children) b.disabled = !live
      pull()
    }
  }
}

// ───────────── Jugadores (dentro del juego) ─────────────
// Lo que enseña (acciones sobre quien está dentro y listas del servidor) lo describe la PLANTILLA del juego (`s.caps.admin`); aquí no hay nada propio de un juego.
function panePlayers(ctx) {
  let D = null; let OPT = null; let sub = null; let busy = false; let last = ''
  const onlineBox = h('div'); const listBox = h('div')
  const listCard = card(null, heading('shield', 'Listas del servidor'), listBox)
  const el = h('div.ws-pane', { dataset: { wsPlayers: '1' } },
    card(null, heading('users', 'Dentro ahora'), onlineBox),
    listCard)
  const admin = () => ctx.s.caps.admin || { online: [], lists: [], nameRe: '^.{1,32}$', nameHint: 'usa el nombre tal como sale en el juego' }
  const nameOk = (n) => { try { return typeof n === 'string' && new RegExp(admin().nameRe).test(n) } catch { return false } }
  const said = (t, n) => String(t).replace('{n}', n)
  const cap = (s) => s[0].toUpperCase() + s.slice(1)
  const inList = (id) => new Set((D?.[id] || []).map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean).map((x) => x.toLowerCase()))

  const act = async (action, name, msg) => {
    try { await api().gsPlayer(ctx.id, action, name); if (msg) toast(msg, 'ok', 3500) } catch (e) { fail(e) }
    setTimeout(load, 700)
  }
  const toggleOn = (L) => !!OPT?.find((o) => o.k === L.toggle.option)?.value
  async function doToggle(L) {
    const v = !toggleOn(L)
    try {
      await api().gsOptionsSet(ctx.id, { [L.toggle.option]: v })
      if (running(ctx.s)) await api().gsCommand(ctx.id, v ? L.toggle.on : L.toggle.off).catch(() => {})
      toast(v ? L.toggle.onMsg : L.toggle.offMsg, 'ok', 4500)
    } catch (e) { fail(e) }
    load()
  }
  const face = (name) => h('div.face', { style: { background: colorFor(name) } }, [...name][0]?.toUpperCase() || '?')

  function render() {
    const s = ctx.s; const live = running(s); const a = admin(); const lists = a.lists || []
    if (!lists.some((l) => l.id === sub)) sub = lists[0]?.id || null
    const key = sig({ live, D, tg: lists.map((l) => (l.toggle ? toggleOn(l) : null)), sub, a })
    if (key === last) return
    last = key
    listCard.hidden = !lists.length

    onlineBox.replaceChildren(...(D?.online?.length && live
      ? D.online.map((n) => {
        const low = n.toLowerCase()
        const tags = lists.filter((l) => l.tag && inList(l.id).has(low)).map((l) => l.tag)
        return h('div.ws-row', { dataset: { plOnline: n } }, face(n),
          h('div.grow', h('div.t', n), h('div.s', tags.join(' · ') || 'Jugador')),
          h('div.acts', ...a.online.map((x) => {
            const undo = x.undo && inList(x.undo.list).has(low)
            const id = undo ? x.undo.id : x.id
            const label = undo ? x.undo.label : x.label
            const dataset = { ['pl' + cap(x.id)]: n }
            if (x.twoStep) return twoStep(label, '¿Seguro?', x.icon, x.tone, { dataset }, () => act(id, n, x.done && said(x.done, n)))
            return h('button.mini' + (x.tone ? '.' + x.tone : ''), { type: 'button', dataset, onclick: () => act(id, n, x.done && said(x.done, n)) }, oi(x.icon, 14), label)
          })))
      })
      : [empty('users', live ? 'No hay nadie dentro ahora mismo.' : 'El servidor está apagado: aquí verás quién juega.')]))

    const L = lists.find((l) => l.id === sub)
    if (!L) { listBox.replaceChildren(); return }
    const seg = h('div.segc', ...lists.map((l) => h('button' + (sub === l.id ? '.on' : ''), { type: 'button', dataset: { plTab: l.id }, onclick: () => { sub = l.id; last = ''; render() } }, l.label, D?.[l.id]?.length ? h('span.n', String(D[l.id].length)) : '')))
    const input = h('input.text', { placeholder: L.placeholder, maxLength: a.nameMax || 32, spellcheck: false, dataset: { plName: '1' } })
    const add = () => {
      const n = input.value.trim()
      if (!nameOk(n)) return toast(`Ese nombre no vale: ${a.nameHint || 'usa el nombre tal como sale en el juego'}.`, 'warn', 5000)
      input.value = ''; act(L.add, n, said(L.addDone, n))
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add() } })
    const rows = (D?.[L.id] || []).map((x) => (typeof x === 'string' ? { n: x } : { n: x?.name, why: x?.reason })).filter((r) => r.n)
    fill(listBox,
      h('div', { style: { display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '12px' } }, seg, h('span.grow', { style: { flex: '1' } }),
        L.toggle && h('label', { style: { display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--text-head)', fontWeight: '600' } }, L.toggle.label, sw(toggleOn(L), { dataset: { plWl: '1' }, 'aria-label': L.label }, () => doToggle(L)))),
      !live && h('div.alert', oi('info', 16), h('span', 'Las órdenes se escriben en la consola del servidor: enciéndelo para cambiar las listas.')),
      h('div.ws-add', { style: { marginTop: '12px' } }, input, h('button.mini.green', { type: 'button', disabled: !live || undefined, dataset: { plAdd: '1' }, onclick: add }, oi('plus', 14), L.addLabel)),
      rows.length ? rows.map((r) => h('div.ws-row', { dataset: { plListed: r.n } }, face(r.n), h('div.grow', h('div.t', r.n), r.why && h('div.s', r.why)),
        h('div.acts', h('button.mini', { type: 'button', disabled: !live || undefined, onclick: () => act(L.remove, r.n) }, oi(L.removeIcon || 'close', 14), L.removeLabel || 'Quitar'))))
        : empty(L.emptyIcon || 'shield', L.empty))
  }

  async function load() {
    if (busy || !ctx.alive()) return
    busy = true
    try {
      const [p, o] = await Promise.all([api().gsPlayers(ctx.id), api().gsOptions(ctx.id).catch(() => null)])
      if (!ctx.alive()) return
      D = p; OPT = o; render()
    } catch { /* se reintenta */ } finally { busy = false }
  }
  return { el, activate: load, update() { load() } }
}

// ───────────── Acceso (quién entra desde la sala) ─────────────
function paneAccess(ctx) {
  const modes = h('div.segc')
  const banner = h('div.alert', { hidden: true }, oi('info', 16), h('span', 'Tu servidor no está abierto a la sala ahora mismo.'),
    h('button.mini.green', { type: 'button', dataset: { srvOpenBtn: '1' }, style: { marginLeft: 'auto' }, onclick: () => api().gsOpen(ctx.id, true).catch(fail).then(refreshServers) }, 'Abrirlo a la sala'))
  const note = h('p.ws-lead', 'Elige quién de tu sala puede conectarse a este servidor por Pchat. Esto solo puede RESTRINGIR: abrirlo a la sala sigue pidiéndote confirmación. A quien quites se le corta al momento si estaba dentro.')
  const list = h('div'); let last = ''
  const el = h('div.ws-pane', { dataset: { wsAccess: '1' } },
    note, banner,
    card(null, heading('shield', 'Quién puede entrar'), modes),
    card(null, heading('users', 'Tu sala'), list))

  const setMode = async (mode) => {
    const s = ctx.s
    const everyone = state.members.filter((m) => m.id !== state.me.id).map((m) => m.id)
    const allow = mode === 'list' ? startAllow(s.access.allow, everyone) : s.access.allow // al elegir personas se parte de «todos» y se quitan los que sobren
    try { await api().gsAccess(ctx.id, { mode, allow }) } catch (e) { fail(e) }
    refreshServers()
  }
  const toggle = async (mid) => {
    const s = ctx.s
    try { await api().gsAccess(ctx.id, { mode: 'list', allow: toggleAllow(s.access.allow, mid) }) } catch (e) { fail(e) }
    refreshServers()
  }
  return {
    el,
    update(s) {
      banner.hidden = s.open || s.roomGone
      const members = state.members.filter((m) => m.id !== state.me.id)
      const key = sig({ m: members.map((x) => [x.id, x.name, x.online, x.av]), a: s.access, p: s.peers })
      if (key === last) return
      last = key
      const list_ = s.access.mode === 'list'
      modes.replaceChildren(
        h('button' + (!list_ ? '.on' : ''), { type: 'button', dataset: { acMode: 'all' }, onclick: () => setMode('all') }, 'Toda la sala'),
        h('button' + (list_ ? '.on' : ''), { type: 'button', dataset: { acMode: 'list' }, onclick: () => setMode('list') }, 'Solo las personas que elija'))
      const peers = new Map(s.peers.map((x) => [x.id, x]))
      const allowed = new Set(s.access.allow)
      list.replaceChildren(...(members.length ? members.map((m) => {
        const inside = peers.get(m.id)
        const yes = !list_ || allowed.has(m.id)
        return h('div.ws-row' + (yes ? '' : '.dim'), { dataset: { acMember: m.id } }, avatar(m, 36),
          h('div.grow', h('div.t', m.name), h('div.s', inside ? `Dentro ahora (${inside.count} ${inside.count === 1 ? 'conexión' : 'conexiones'})` : m.online ? 'En línea' : 'Sin conexión')),
          inside && h('span.tag.ok', 'Jugando'),
          list_ ? sw(yes, { dataset: { acToggle: m.id }, 'aria-label': `Dejar entrar a ${m.name}` }, () => toggle(m.id)) : h('span.tag', 'Puede entrar'))
      }) : [empty('users', 'No hay nadie más en esta sala todavía.')]))
    }
  }
}

// ───────────── Mundos y archivos ─────────────
function paneFiles(ctx) {
  let rel = ''; let view = null; let worlds = []; let listing = null; let busyL = false; let busyW = false; let lastL = ''; let lastW = ''; let n = 0; let again = false
  const worldsBox = h('div'); const crumbs = h('div.fb-crumbs'); const listBox = h('div'); const viewBox = h('div')
  const el = h('div.ws-pane', { dataset: { wsFiles: '1' } },
    heading('cube', 'Mundos', h('button.mini', { type: 'button', onclick: () => api().gsFolder(ctx.id).catch(fail) }, oi('folder', 14), 'Abrir la carpeta en el equipo')),
    worldsBox,
    heading('folder', 'Archivos de la carpeta'),
    h('p.ws-lead', { style: { marginBottom: '10px' } }, 'Solo se pueden mirar: para cambiar algo, usa las otras pestañas o abre la carpeta en tu equipo.'),
    crumbs, viewBox, listBox)

  const go = (r) => { rel = r; view = null; lastL = ''; loadList(true) }
  async function loadWorlds() {
    if (busyW || !ctx.alive()) return
    busyW = true
    try { worlds = await api().gsWorlds(ctx.id); if (ctx.alive()) renderWorlds() } catch {} finally { busyW = false }
  }
  async function loadList(force) {
    if (!ctx.alive() || (view && !force)) return
    if (busyL) { if (force) again = true; return }
    busyL = true
    try { listing = await api().gsFiles(ctx.id, rel); if (ctx.alive()) renderList() } catch (e) { if (rel) { rel = ''; lastL = ''; again = true } else fail(e) } finally { busyL = false; if (again) { again = false; loadList(true) } }
  }
  async function open(r) {
    try { view = await api().gsFileRead(ctx.id, r); renderView() } catch (e) { fail(e) }
  }
  function renderWorlds() {
    const key = sig(worlds)
    if (key === lastW) return
    lastW = key
    worldsBox.replaceChildren(worlds.length
      ? h('div.wd-grid', ...worlds.map((w) => h('div.wd', { dataset: { world: w.rel } },
        h('div.t', oi('cube', 18), h('span', w.name), w.main && h('span.tag.brand', 'Principal')),
        h('div.s', `${fmtBytes(w.size)}${w.partial ? '+' : ''} · ${w.files}${w.partial ? '+' : ''} archivos`), h('div.s', w.mtime ? 'Cambió ' + ago(w.mtime) : ''),
        h('div.acts', h('button.mini', { type: 'button', onclick: () => go(w.rel) }, oi('eye', 14), 'Ver archivos'), h('button.mini', { type: 'button', onclick: () => ctx.backupNow() }, oi('archive', 14), 'Copia')))))
      : h('div', { style: { marginBottom: '18px' } }, empty('cube', 'Todavía no hay ningún mundo guardado: aparecerá cuando el servidor lo cree por primera vez.')))
  }
  function renderView() {
    viewBox.replaceChildren(...(view ? [h('div.fb-view', { style: { marginBottom: '12px' }, dataset: { fbView: view.rel } },
      h('div.bar', oi('file', 16), h('b.grow', view.rel), h('span', fmtBytes(view.size)),
        !view.binary && h('button.mini', { type: 'button', onclick: () => navigator.clipboard?.writeText(view.text).then(() => toast('Copiado.', 'ok', 2000)).catch(() => {}) }, oi('copy', 14), 'Copiar'),
        h('button.mini', { type: 'button', onclick: () => { view = null; renderView(); loadList(true) } }, oi('close', 14), 'Cerrar')),
      view.binary ? h('pre', 'Es un archivo binario (no es texto): no se puede mostrar aquí.') : h('pre', view.text + (view.truncated ? '\n\n… (solo se enseña el principio del archivo)' : '')))] : []))
  }
  function renderList() {
    if (!listing) return
    const key = sig({ rel, l: listing })
    if (key === lastL) return
    lastL = key
    const parts = rel ? rel.split('/') : []
    crumbs.replaceChildren(h('button.fb-crumb' + (parts.length ? '' : '.last'), { type: 'button', onclick: () => go('') }, 'Servidor'),
      ...parts.flatMap((p, i) => [h('span.fb-sep', oi('chev', 12)), h('button.fb-crumb' + (i === parts.length - 1 ? '.last' : ''), { type: 'button', onclick: () => go(parts.slice(0, i + 1).join('/')) }, p)]))
    const rows = listing.entries.map((e) => {
      const full = rel ? rel + '/' + e.name : e.name
      const inner = [oi(e.dir ? 'folder' : 'file', 17), h('span.nm', e.name), h('span.sz', e.dir ? '' : fmtBytes(e.size)), h('span.dt', e.mtime ? fmtStamp(e.mtime) : '')]
      return e.link ? h('div.fb-row', { title: 'Un enlace: no se abre' }, ...inner)
        : h('button.fb-row', { type: 'button', dataset: { fbEntry: e.name, fbDir: e.dir ? '1' : '' }, onclick: () => (e.dir ? go(full) : open(full)) }, ...inner)
    })
    listBox.replaceChildren(h('div.fb-list', h('div.fb-row.head', h('span'), h('span', 'Nombre'), h('span.sz', 'Tamaño'), h('span.dt', 'Modificado')),
      ...(rows.length ? rows : [h('div.fb-row', h('span'), h('span.nm', { style: { color: 'var(--text-muted)' } }, 'La carpeta está vacía.'))]),
      listing.more && h('div.fb-row', h('span'), h('span.nm', { style: { color: 'var(--text-muted)' } }, 'Hay más archivos de los que se enseñan aquí.'))))
  }
  return {
    el,
    activate() { loadWorlds(); loadList(true) },
    update() { if (n++ % 3 === 0) { loadWorlds(); loadList(false) } }
  }
}

// ───────────── Copias de seguridad ─────────────
const KIND_TAG = { manual: ['brand', 'Manual'], auto: ['', 'Automática'], previa: ['warn', 'Previa a restaurar'] }

function paneBackups(ctx) {
  let data = { list: [], busy: null, msg: null }; let busy = false; let last = ''
  const info = h('p.ws-lead'); const top = h('div'); const listBox = h('div'); const auto = h('div.alert.ok', oi('clock', 16), h('span'), h('button.mini', { type: 'button', style: { marginLeft: 'auto' }, onclick: () => ctx.go('politicas') }, 'Cambiar'))
  const create = h('button.mini.green', { type: 'button', dataset: { bkCreate: '1' }, onclick: async (e) => { e.currentTarget.disabled = true; await ctx.backupNow(); load() } }, oi('archive', 15), 'Hacer una copia ahora')
  const el = h('div.ws-pane', { dataset: { wsBackups: '1' } },
    card(null, heading('archive', 'Copias de seguridad', create, h('button.mini', { type: 'button', onclick: () => api().gsBackupFolder(ctx.id).catch(fail) }, oi('folder', 14), 'Abrir la carpeta de copias')), info, auto, top),
    listBox)

  async function restore(b, btn) {
    btn.disabled = true
    const keep = btn.lastChild.textContent
    btn.lastChild.textContent = 'Esperando tu confirmación…'
    try { await api().gsBackupRestore(ctx.id, b.name) } catch (e) { if (!/Cancelado/.test(String(e?.message))) fail(e) }
    if (btn.isConnected) { btn.disabled = false; btn.lastChild.textContent = keep }
    refreshServers(); load()
  }
  async function remove(b) { try { await api().gsBackupDelete(ctx.id, b.name) } catch (e) { fail(e) } refreshServers(); load() }

  function render() {
    const s = ctx.s
    const working = s.backupState?.state === 'working' || data.busy
    const key = sig({ l: data.list, w: !!working, st: s.status, ms: s.backupState })
    create.disabled = !!working || undefined
    if (key === last) return
    last = key
    top.replaceChildren(...[
      s.backupState?.state === 'working' && h('div.bk-work', { dataset: { bkWorking: '1' } }, oi('sync', 18), h('div.grow', h('div', s.backupState.what || 'Trabajando…'), h('div.srv-bar.indet', h('i')))),
      s.backupState?.state === 'error' && h('div.alert.bad', oi('warn', 16), h('span', s.backupState.error || 'La copia ha fallado.'))
    ].filter(Boolean))
    const stopped = idle(s)
    listBox.replaceChildren(...(data.list.length ? data.list.map((b) => {
      const [tk, tl] = KIND_TAG[b.kind] || ['', b.kind]
      const rbtn = h('button.mini', { type: 'button', disabled: !stopped || undefined, tip: stopped ? 'Volver el servidor a como estaba entonces' : 'Apaga el servidor para restaurar', dataset: { bkRestore: b.name }, onclick: (e) => restore(b, e.currentTarget) }, oi('restore', 14), h('span', 'Restaurar'))
      return h('div.bk-row', { dataset: { backup: b.name, kind: b.kind } }, h('div.ws-ico', oi('archive', 20)),
        h('div.grow', h('div.t', fmtStamp(b.at)), h('div.s', `${ago(b.at)} · ${fmtBytes(b.size)}`)), h('span.tag' + (tk ? '.' + tk : ''), tl),
        rbtn, twoStep('Borrar', '¿Seguro?', 'trash', 'danger', { dataset: { bkDelete: b.name } }, () => remove(b)))
    }) : [empty('archive', 'Aún no hay ninguna copia. Haz la primera con el botón de arriba: con el servidor encendido o apagado.')]))
  }
  async function load() {
    if (busy || !ctx.alive()) return
    busy = true
    try { data = await api().gsBackups(ctx.id); if (ctx.alive()) render() } catch {} finally { busy = false }
  }
  return {
    el,
    activate: load,
    update(s) {
      const hot = s.caps.hot && running(s)
      setText(info, 'Se guarda el mundo y las listas de jugadores (no el programa del servidor). ' + (hot ? 'Con el servidor encendido se hace sin pararlo: Pchat pide al juego que guarde y pausa el guardado un instante. ' : '') + 'Para volver a una copia, el servidor tiene que estar apagado; antes de restaurar Pchat guarda cómo está ahora, así que siempre se puede deshacer.')
      const t = backupSummary(s.policy)
      auto.hidden = !t; setText(auto.children[1], 'Copias automáticas: ' + t)
      render(); load()
    }
  }
}

// ───────────── Opciones ─────────────
function paneOptions(ctx) {
  const gen = {} // lo que se cambió en lo general (nombre, jugadores, memoria)
  const game = {} // y en las opciones del juego
  let defs = null; const rows = new Map(); let busy = false
  const saveBar = h('div.ws-save', { hidden: true, dataset: { optBar: '1' } }, h('span.grow'),
    h('button.mini', { type: 'button', onclick: () => discard() }, 'Descartar'),
    h('button.mini.green', { type: 'button', dataset: { optSave: '1' }, onclick: () => save(false) }, oi('check', 14), 'Guardar'),
    h('button.mini', { type: 'button', hidden: true, dataset: { optSaveRestart: '1' }, onclick: () => save(true) }, oi('restart', 14), 'Guardar y reiniciar'))
  const barText = saveBar.firstChild
  const dirty = () => Object.keys(gen).length + Object.keys(game).length
  const refreshBar = () => {
    const n = dirty()
    saveBar.hidden = !n
    setText(barText, n === 1 ? '1 cambio sin guardar' : `${n} cambios sin guardar`)
    saveBar.children[3].hidden = !running(ctx.s)
  }
  const mark = (store, k, v, orig) => { if (sig(v) === sig(orig)) delete store[k]; else store[k] = v; refreshBar() }

  const name = h('input.text', { maxLength: 40, spellcheck: false, dataset: { optName: '1' }, oninput: (e) => mark(gen, 'name', e.target.value, ctx.s.name) })
  const maxp = h('input.text', { type: 'number', min: 1, max: 100, dataset: { optMax: '1' }, oninput: (e) => mark(gen, 'maxPlayers', Number(e.target.value), ctx.s.maxPlayers) })
  const ram = h('select', { dataset: { optRam: '1' }, onchange: (e) => mark(gen, 'ramMb', Number(e.target.value), ctx.s.ramMb) })
  const rowName = opt('Nombre', 'Como lo ves tú y tus amigos en Pchat.', name)
  const rowMax = opt('Jugadores como máximo', 'Se aplica al reiniciar el servidor.', maxp)
  const rowRam = opt('Memoria', 'Para los servidores de Java. Se aplica al reiniciar.', ram)
  const gameCard = card({ hidden: true }, heading('sliders', 'Del juego', h('span.tag', 'se aplican al reiniciar')))
  const gameList = h('div'); gameCard.append(gameList)
  const info = h('div'); const remove = h('div')
  let removing = false; let alsoBackups = false
  const drawRemove = () => remove.replaceChildren(removing
    ? h('div', h('p.ws-lead', { style: { marginBottom: '10px' } }, 'Pchat dejará de gestionarlo y lo cierra a la sala. Tu carpeta y tu mundo NO se tocan.'),
      h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', margin: '0 0 12px', color: 'var(--text)', textTransform: 'none', fontWeight: '400' } },
        h('input', { type: 'checkbox', checked: alsoBackups, dataset: { optRmBackups: '1' }, onchange: (e) => { alsoBackups = e.target.checked } }), 'Borrar también sus copias de seguridad de Pchat'),
      h('div.ws-quick', h('button.mini.arm', { type: 'button', dataset: { srvRemoveYes: ctx.id }, onclick: async () => { try { await api().gsRemove(ctx.id, { backups: alsoBackups }) } catch (e) { fail(e) } removing = false; refreshServers() } }, oi('trash', 14), 'Quitar'),
        h('button.mini', { type: 'button', onclick: () => { removing = false; drawRemove() } }, 'No')))
    : h('button.mini.danger', { type: 'button', dataset: { srvRemove: ctx.id }, onclick: () => { removing = true; drawRemove() } }, oi('trash', 14), 'Quitar este servidor de Pchat…'))
  drawRemove()
  const el = h('div.ws-pane', { dataset: { wsOptions: '1' } },
    card(null, heading('server', 'General'), rowName, rowMax, rowRam),
    gameCard,
    card(null, heading('info', 'Tu servidor'), info),
    card(null, heading('warn', 'Zona delicada'), remove),
    saveBar)

  function buildGame(list) {
    rows.clear()
    gameList.replaceChildren(...list.map((o) => {
      let ctrl; let set
      if (o.t === 'bool') { ctrl = sw(o.value, { dataset: { opt: o.k }, 'aria-label': o.label }, () => { const v = !ctrl.classList.contains('on'); setOn(ctrl, v); mark(game, o.k, v, defs.find((x) => x.k === o.k).value) }); set = (v) => setOn(ctrl, v) }
      else if (o.t === 'enum') { ctrl = h('select', { dataset: { opt: o.k }, onchange: (e) => mark(game, o.k, e.target.value, defs.find((x) => x.k === o.k).value) }, ...o.values.map(([v, t]) => h('option', { value: v }, t))); set = (v) => { ctrl.value = v } }
      else if (o.t === 'int') { ctrl = h('input.text', { type: 'number', min: o.min, max: o.max, dataset: { opt: o.k }, oninput: (e) => mark(game, o.k, Number(e.target.value), defs.find((x) => x.k === o.k).value) }); set = (v) => setVal(ctrl, v) }
      else { ctrl = h('input.text', { type: 'text', maxLength: o.max || 60, spellcheck: false, dataset: { opt: o.k }, oninput: (e) => mark(game, o.k, e.target.value, defs.find((x) => x.k === o.k).value) }); set = (v) => setVal(ctrl, v) }
      set(o.value)
      rows.set(o.k, set)
      return opt(o.label, o.hint, ctrl)
    }))
  }
  async function loadGame() {
    if (busy || !ctx.alive() || !ctx.s.caps.options) return
    busy = true
    try {
      const list = await api().gsOptions(ctx.id)
      if (!ctx.alive() || !list) return
      const first = !defs
      defs = list
      if (first) buildGame(list)
      else for (const o of list) if (!(o.k in game)) rows.get(o.k)?.(o.value)
      gameCard.hidden = false
    } catch {} finally { busy = false }
  }
  function discard() {
    for (const k of Object.keys(gen)) delete gen[k]
    for (const k of Object.keys(game)) delete game[k]
    for (const o of defs || []) rows.get(o.k)?.(o.value)
    fillGeneral(ctx.s, true); refreshBar()
  }
  async function save(restart) {
    try {
      if (Object.keys(gen).length) { await api().gsEdit(ctx.id, { ...gen }); for (const k of Object.keys(gen)) delete gen[k] }
      if (Object.keys(game).length) { await api().gsOptionsSet(ctx.id, { ...game }); for (const k of Object.keys(game)) delete game[k] }
      if (restart) { await api().gsStop(ctx.id); await api().gsStart(ctx.id) } else toast('Cambios guardados. Se aplican al reiniciar el servidor.', 'ok', 5000)
    } catch (e) {
      // si algo no vale NO se tocan los campos: la persona sigue viendo (y puede corregir) justo lo que escribió
      fail(e); refreshBar(); refreshServers(); return
    }
    defs = null; refreshBar(); refreshServers(); loadGame()
  }
  function fillGeneral(s, force) {
    if (force || !('name' in gen)) setVal(name, s.name)
    if (force || !('maxPlayers' in gen)) setVal(maxp, s.maxPlayers)
    if (force || !('ramMb' in gen)) { if (!ram.querySelector(`option[value="${s.ramMb}"]`)) buildRam(s); ram.value = String(s.ramMb) }
  }
  function buildRam(s) {
    const list = [1, 2, 3, 4, 6, 8, 12, 16].map((x) => x * 1024).filter((m) => m <= Math.max(2048, GS.sys.totalMemMb * 0.75))
    if (!list.includes(s.ramMb)) list.push(s.ramMb)
    list.sort((a, b) => a - b)
    ram.replaceChildren(...list.map((m) => h('option', { value: String(m) }, `${m / 1024} GB${m === GS.sys.ramDefaultMb ? ' (recomendado)' : ''}`)))
  }
  let infoSig = ''
  return {
    el,
    activate() { loadGame() },
    update(s) {
      rowMax.hidden = !s.caps.maxPlayers; rowRam.hidden = s.kind !== 'jar'
      fillGeneral(s, false); refreshBar()
      const k = sig([s.dir, s.file, s.port, s.protos, s.args, s.kind, s.ramMb])
      if (k !== infoSig) {
        infoSig = k
        fill(info,
          opt('Carpeta', null, h('button.mini', { type: 'button', onclick: () => api().gsFolder(ctx.id).catch(fail) }, oi('folder', 14), 'Abrir')),
          h('div.s', { style: { color: 'var(--text-muted)', fontSize: '13px', wordBreak: 'break-all', userSelect: 'text', margin: '-6px 0 6px' } }, s.dir),
          opt('Se arranca con', null, h('code', s.file)),
          opt('Puerto', null, h('span', `${s.port} (${s.protos.join(' y ').toUpperCase()})`)),
          s.args.length > 0 && opt('Argumentos', null, h('code', s.args.join(' '))))
      }
      loadGame()
    }
  }
}

// ───────────── Alojamiento por turnos ─────────────
function paneRot(ctx) {
  const body = h('div.ws-pane', { dataset: { wsRot: '1' } })
  let last = ''
  let stale = null // el último rechazo de «Encender para jugar» (si había una copia más reciente, se ofrece encenderlo igualmente)
  // Tras cualquier orden (también si se rechaza o se cancela) se repinta el panel: los botones se desactivan al pulsarlos y, si nada cambió, volverían a verse apagados.
  const act = async (fn) => { try { await fn() } catch (e) { fail(e) } last = ''; refreshServers() }
  const play = (force) => act(async () => {
    const r = await api().gsRotPlay(ctx.id, { force })
    stale = r.ok ? null : r.why === 'stale' ? r.text : null
    if (!r.ok) toast(r.text || 'Ahora mismo no se puede alojar.', r.why === 'held' ? 'info' : 'warn', 9000)
  })
  const sizeOf = (n) => (n > 0 ? fmtBytes(n) : '—')

  const intro = (s) => [
    card({ dataset: { rotIntro: '1' } }, heading('turns', 'Que la sala lo aloje por turnos'),
      h('p.ws-lead', 'El mundo viaja entre los amigos que lo acepten y lo enciende quien esté conectado: se puede jugar aunque tú no estés. Solo viaja el mundo (nunca los programas), cada amigo tiene que aceptarlo antes en su equipo y quien lo aloja puede ver y cambiar el mundo, así que ofrécelo a gente de confianza.'),
      !s.room || s.roomGone
        ? h('div.alert', oi('warn', 16), h('span', 'Este servidor necesita una sala abierta.'))
        : !idle(s) ? h('div.alert', { dataset: { rotNeedOff: '1' } }, oi('info', 16), h('span', 'Apaga primero el servidor: con el alojamiento por turnos se enciende solo cuando le toca a alguien conectado.'))
        : h('div.row', h('button.btn.green', { type: 'button', dataset: { rotEnable: '1' }, onclick: (e) => { e.currentTarget.disabled = true; act(() => api().gsRotEnable(ctx.id)) } }, oi('turns', 16), 'Activar el alojamiento por turnos')))
  ]

  const active = (s) => {
    const rs = s.rotStatus || {}
    const live = !!rs.running
    const other = live && rs.holder && !rs.mine && rs.alive
    const canAsk = live && !other && !rs.mine && !rs.sync && rs.canHost !== undefined
    const sync = rs.sync
    const pct = sync && sync.total > 0 ? Math.min(100, Math.round((sync.bytes / sync.total) * 100)) : 0
    return [
      card({ dataset: { rotState: rs.mine ? 'mine' : other ? 'other' : 'free' } },
        heading('turns', 'Ahora mismo', rs.mine ? h('span.tag.ok', 'Lo alojas tú') : other ? h('span.tag', 'Lo aloja ' + rs.holderName) : h('span.tag', 'Sin anfitrión')),
        h('p.ws-lead', { dataset: { rotLine: '1' } }, rotLine(s)),
        sync && [h('div.srv-bar', h('i', { style: { width: Math.max(3, pct) + '%' } })), h('div.svc-hint', `${pct} % · ${fmtBytes(sync.bytes)} de ${fmtBytes(sync.total)}`)],
        rs.note && h('div.svc-hint', rs.note),
        other && h('div.svc-hint', 'Para jugar entra desde «Unirme», en la oferta de su servidor.'),
        h('div.row',
          canAsk && h('button.btn.green', { type: 'button', dataset: { rotPlay: '1' }, onclick: (e) => { e.currentTarget.disabled = true; play(false) } }, oi('power', 16), 'Encender para jugar'),
          canAsk && stale && twoStep('Encenderlo con mi copia', 'Seguro: se pierde lo más nuevo', 'power', 'warn', { dataset: { rotForce: '1' } }, () => play(true)),
          rs.mine && h('button.btn.secondary', { type: 'button', dataset: { rotPass: '1' }, onclick: (e) => { e.currentTarget.disabled = true; act(() => api().gsRotStop(ctx.id, { pass: true })) } }, oi('turns', 16), 'Pasar el turno'),
          rs.mine && h('button.btn.secondary', { type: 'button', dataset: { rotOff: '1' }, onclick: (e) => { e.currentTarget.disabled = true; act(() => api().gsRotStop(ctx.id, { pass: false })) } }, oi('stop', 14), 'Apagar para todos'))),
      card({ dataset: { rotCopy: '1' } }, heading('archive', 'Tu copia del mundo'),
        h('div.ws-opt', h('div.grow', h('div.t', rs.nocopy ? 'Aún no la tienes' : rs.behind ? 'Hay una copia más reciente en otro equipo' : 'Al día'),
          h('div.s', live ? `${sizeOf(rs.size)}${rs.lastSnap ? ' · última copia ' + ago(rs.lastSnap) : ''}` : ''))),
        rs.behind && !rs.sync && h('div.svc-hint', 'Se actualizará sola cuando el servidor esté apagado.'),
        h('p.muted.ws-note', 'Antes de cambiar tu carpeta con un mundo nuevo, Pchat guarda una copia «previa» (pestaña Copias) por si quieres volver atrás.')),
      card({ dataset: { rotPeople: '1' } }, heading('users', 'Quién puede alojarlo'),
        (rs.cands && rs.cands.length ? rs.cands.map((c) => h('div.ws-row', { dataset: { rotCand: c.id } }, h('div.grow', h('div.t', c.name), h('div.s', c.holder ? 'Alojándolo ahora' : !c.ok ? 'En pausa' : c.behind ? 'Con una copia anterior' : 'Con la copia al día')), c.holder && h('span.tag.ok', 'Anfitrión'))) : [h('div.svc-hint', 'Nadie más está conectado ahora mismo.')])),
      card({ dataset: { rotMine: '1' } }, heading('sliders', 'Lo tuyo'),
        opt('Alojarlo cuando me toque', 'Si lo desactivas, solo guardas la copia del mundo y nunca se encenderá solo en tu equipo.', sw(rs.willing !== false, { dataset: { rotWilling: '1' }, 'aria-label': 'Alojarlo cuando me toque' }, () => act(() => api().gsRotWilling(ctx.id, !(ctx.s.rotStatus?.willing !== false))))),
        h('div.row', twoStep('Dejar el alojamiento por turnos', 'Seguro: pasa el turno y lo dejo', 'close', 'warn', { dataset: { rotLeave: '1' } }, () => act(() => api().gsRotOff(ctx.id)))))
    ]
  }

  return {
    el: body,
    update(s) {
      const key = sig({ on: s.rot?.on, r: s.rotStatus, room: s.roomGone, st: s.status, stale: !!stale })
      if (key === last) return
      last = key
      body.replaceChildren(...(s.rot?.on ? active(s) : intro(s)).flat().filter(Boolean))
    }
  }
}

// ───────────── Políticas ─────────────
const STOP_MIN = [5, 10, 15, 30, 60, 120, 240]
const EVERY_H = [1, 2, 3, 6, 12, 24, 48, 168]
const KEEP_N = [1, 2, 3, 5, 10, 15, 20, 30]
const everyLabel = (n) => (n === 1 ? 'Cada hora' : n === 24 ? 'Cada día' : n === 168 ? 'Cada semana' : n === 48 ? 'Cada 2 días' : `Cada ${n} horas`)
const minLabel = (n) => (n < 60 ? `${n} minutos` : n === 60 ? '1 hora' : `${n / 60} horas`)
// Encendido programado: el número de día es el de JavaScript (0 = domingo); se enseñan de lunes a domingo. La hora es la LOCAL de este equipo.
const SCHED_DAYS = [[1, 'Lun'], [2, 'Mar'], [3, 'Mié'], [4, 'Jue'], [5, 'Vie'], [6, 'Sáb'], [0, 'Dom']]
const SCHED_FOR = [0, 60, 120, 180, 240, 360, 480, 720]
const forLabel = (n) => (n === 0 ? 'Sin hora de apagado' : n === 60 ? 'Tras 1 hora' : `Tras ${n / 60} horas`)
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
function whenLabel(ms) {
  const d = new Date(ms); const n = new Date()
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(n.getFullYear(), n.getMonth(), n.getDate())) / 86_400_000)
  const hm = hhmm(d.getHours() * 60 + d.getMinutes())
  return days <= 0 ? `hoy a las ${hm}` : days === 1 ? `mañana a las ${hm}` : `el ${d.toLocaleDateString('es', { weekday: 'long' })} a las ${hm}`
}

function panePolicies(ctx) {
  const patch = async (p) => { try { await api().gsPolicy(ctx.id, p) } catch (e) { fail(e) } refreshServers() }
  const select = (list, label, attrs, onchange) => h('select', { ...attrs, onchange: (e) => onchange(Number(e.target.value)) }, ...list.map((n) => h('option', { value: String(n) }, label(n))))
  const swStop = sw(false, { dataset: { polAutoStop: '1' }, 'aria-label': 'Apagar cuando no haya nadie' }, () => patch({ autoStopMin: ctx.s.policy.autoStopMin ? 0 : 30 }))
  const selStop = select(STOP_MIN, minLabel, { dataset: { polStopMin: '1' } }, (n) => patch({ autoStopMin: n }))
  const stopNote = h('div.alert', { hidden: true }, oi('info', 16), h('span', 'Este juego no cuenta jugadores, así que no puede saber cuándo se queda vacío.'))
  const swRestart = sw(false, { dataset: { polAutoRestart: '1' }, 'aria-label': 'Volver a encenderlo si se cae' }, () => patch({ autoRestart: !ctx.s.policy.autoRestart }))
  const swBk = sw(false, { dataset: { polBackup: '1' }, 'aria-label': 'Copia automática' }, () => patch({ backupEveryH: ctx.s.policy.backupEveryH ? 0 : 6 }))
  const selEvery = select(EVERY_H, everyLabel, { dataset: { polEvery: '1' } }, (n) => patch({ backupEveryH: n }))
  const selKeep = select(KEEP_N, (n) => `Las últimas ${n}`, { dataset: { polKeep: '1' } }, (n) => patch({ backupKeep: n }))
  const swOnStop = sw(false, { dataset: { polOnStop: '1' }, 'aria-label': 'Una copia al apagarlo' }, () => patch({ backupOnStop: !ctx.s.policy.backupOnStop }))
  // Encendido programado (un solo panel, se actualiza en su sitio): el proceso principal es quien enciende y apaga; esto solo PIDE el horario
  const schedPatch = (p) => patch({ schedule: p })
  const swSched = sw(false, { dataset: { schedOn: '1' }, 'aria-label': 'Encender a una hora' }, () => { const c = ctx.s.policy.schedule; schedPatch(c.on ? { on: false } : { on: true, days: c.days || 127 }) })
  const dayBtns = SCHED_DAYS.map(([n, t]) => h('button.sch-day', { type: 'button', 'aria-pressed': 'false', dataset: { schedDay: String(n) }, onclick: () => schedPatch({ days: ctx.s.policy.schedule.days ^ (1 << n) }) }, t))
  const atIn = h('input.text', { type: 'time', dataset: { schedAt: '1' }, 'aria-label': 'Hora de encendido', onchange: (e) => { const m = /^(\d\d):(\d\d)$/.exec(e.target.value); if (m) schedPatch({ at: Number(m[1]) * 60 + Number(m[2]) }) } })
  const forSel = select(SCHED_FOR, forLabel, { dataset: { schedFor: '1' }, 'aria-label': 'Cuándo se apaga' }, (n) => schedPatch({ forMin: n }))
  const schedNext = h('div.sch-next', { dataset: { schedNext: '1' } })
  const schedBody = h('div.sch-body', { dataset: { schedBody: '1' }, hidden: true },
    h('div.sch-days', ...dayBtns),
    h('div.sch-row', h('label', 'A las'), atIn, h('label', 'Se apaga'), forSel),
    schedNext)
  const rStop = opt('Apagar cuando no haya nadie', 'Ahorra recursos: si pasa este rato sin jugadores, se apaga guardando el mundo.', h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, selStop, swStop))
  const rEvery = opt('Hacer copias solas', 'Mientras el servidor esté encendido.', h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, selEvery, swBk))
  const rKeep = opt('Cuántas automáticas guardar', 'Las más antiguas se borran solas. Tus copias manuales no se tocan.', selKeep)
  const el = h('div.ws-pane', { dataset: { wsPolicies: '1' } },
    h('p.ws-lead', 'Lo que tu servidor hace por su cuenta. Todo viene apagado: nada ocurre sin que lo pidas. Los cambios se guardan al momento.'),
    card({ dataset: { schedCard: '1' } }, heading('calendar', 'Encendido programado'),
      opt('Encender a una hora', 'Enciende el servidor solo, los días que elijas (hora de este equipo). Solo funciona con Pchat abierto: puede estar en la bandeja del sistema.', swSched), schedBody),
    card(null, heading('power', 'Encendido'), rStop, stopNote,
      opt('Volver a encenderlo si se cae', 'Si se cierra solo por un fallo, Pchat lo enciende otra vez (con tope: no insiste si se cae sin parar).', swRestart)),
    card(null, heading('archive', 'Copias de seguridad'), rEvery, rKeep, opt('Una copia al apagarlo', 'Cada vez que se apaga, para tener siempre la última partida.', swOnStop)))
  return {
    el,
    update(s) {
      const p = s.policy
      setOn(swStop, p.autoStopMin > 0); setSel(selStop, p.autoStopMin || 30, minLabel); selStop.disabled = !p.autoStopMin || !s.caps.count; swStop.disabled = !s.caps.count
      stopNote.hidden = s.caps.count
      setOn(swRestart, p.autoRestart)
      const sc = p.schedule
      setOn(swSched, sc.on); schedBody.hidden = !sc.on
      for (const b of dayBtns) { const on = (sc.days & (1 << Number(b.dataset.schedDay))) !== 0; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)) }
      if (document.activeElement !== atIn) atIn.value = hhmm(sc.at)
      setSel(forSel, sc.forMin, forLabel)
      schedNext.textContent = !sc.days ? 'Elige al menos un día.' : s.nextStart ? `Próximo encendido: ${whenLabel(s.nextStart)}${sc.forMin ? `, apagado ${sc.forMin / 60 === 1 ? 'una hora después' : `${sc.forMin / 60} horas después`}` : ''}.` : ''
      setOn(swBk, p.backupEveryH > 0); setSel(selEvery, p.backupEveryH || 6, everyLabel); selEvery.disabled = !p.backupEveryH
      setSel(selKeep, p.backupKeep, (n) => `Las últimas ${n}`); setOn(swOnStop, p.backupOnStop)
    }
  }
}

