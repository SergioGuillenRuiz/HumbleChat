// Ventanas flotantes: avisos, visor de imágenes, selector de pantalla, confirmaciones,
// menú de volumen por usuario y Ajustes.
import { perfLabel } from '../perflogic.js'
import { h, $, store, avatar } from '../util.js'
import { icon } from '../icons.js'
import { state, bus, member, channel } from '../state.js'
import { setMute } from './mutes.js'
import { openBackup, backupLine } from './backup.js'
import { recoveryBox } from './recovery.js'
import { LEVEL_LABEL } from '../mutelogic.js'
import { clashes, rawName } from '../namelogic.js'
import { MODES, modeOf } from '../qualitylogic.js'
import { openGov } from './gov.js'

// ───────────── Avisos ─────────────
/** `action` = { label, onclick }: un botón en el propio aviso (pulsarlo lo cierra). */
export function toast(text, kind = 'info', ms = 5000, action = null) {
  let box = $('#toasts')
  if (!box) { box = h('div#toasts'); document.body.append(box) }
  let timer = null
  const dismiss = () => { clearTimeout(timer); el.classList.add('out'); setTimeout(() => el.remove(), 250) }
  const el = h('div.toast.' + kind + (action ? '.has-action' : ''), text,
    action && h('button.btn.green.small.toast-action', { type: 'button', onclick: () => { dismiss(); try { action.onclick() } catch { /* el aviso ya se cerró */ } } }, action.label))
  box.append(el)
  timer = setTimeout(dismiss, ms)
}

export function layer(cls) {
  const el = h('div.layer.' + cls)
  document.body.append(el)
  const close = () => { el.remove(); document.removeEventListener('keydown', onKey, true) }
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); el.dispatchEvent(new Event('dismiss')) } }
  document.addEventListener('keydown', onKey, true)
  return { el, close }
}

// ───────────── Visor de imágenes ─────────────
export function openLightbox(att) {
  const { el, close } = layer('lightbox')
  const src = `humble://blob/${att.h}?m=${encodeURIComponent(att.mime)}`
  el.append(
    h('img', { src, alt: att.name, onclick: (e) => e.stopPropagation() }),
    h('div.lb-bar', { onclick: (e) => e.stopPropagation() },
      h('span.lb-name', att.name),
      h('button.lb-btn', { onclick: () => window.humble.saveBlob(att.h, att.name) }, icon('download', 16), 'Guardar')
    )
  )
  el.addEventListener('click', close)
}

// ───────────── Confirmación ─────────────
export function confirmModal({ title, body, confirm = 'Aceptar', danger = false }) {
  return new Promise((resolve) => {
    const { el, close } = layer('modal-bg')
    let done = false
    const finish = (v) => { if (done) return; done = true; close(); resolve(v) }
    el.addEventListener('dismiss', () => finish(false))
    el.addEventListener('mousedown', (e) => { if (e.target === el) finish(false) })
    el.append(h('div.modal',
      h('div.modal-body', h('h2', title), body),
      h('div.modal-foot',
        h('button.btn.link', { onclick: () => finish(false) }, 'Cancelar'),
        h('button.btn' + (danger ? '.danger' : '.brand'), { onclick: () => finish(true), autofocus: true }, confirm)
      )
    ))
    $('.modal-foot .btn:last-child', el).focus()
  })
}

// ───────────── Pedir un texto ─────────────
export function promptModal({ title, label, value = '', confirm = 'Aceptar', max = 32 }) {
  return new Promise((resolve) => {
    const { el, close } = layer('modal-bg')
    let done = false
    const finish = (v) => { if (done) return; done = true; close(); resolve(v) }
    const input = h('input.text', { value, maxLength: max, spellcheck: false, onkeydown: (e) => { if (e.key === 'Enter') finish(input.value.trim() || null) } })
    el.addEventListener('dismiss', () => finish(null))
    el.addEventListener('mousedown', (e) => { if (e.target === el) finish(null) })
    el.append(h('div.modal',
      h('div.modal-body', h('h2', title), h('label.field', label, input)),
      h('div.modal-foot', h('button.btn.link', { onclick: () => finish(null) }, 'Cancelar'), h('button.btn.brand', { onclick: () => finish(input.value.trim() || null) }, confirm))))
    input.focus(); input.select()
  })
}

const roomError = (e) => toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 8000)

/** Si estás en una llamada, cambiar de sala la corta: se pide confirmación. true = se puede seguir. */
export async function leaveCallBeforeRoomChange(texto = 'Al cambiar de sala saldrás de la llamada.') {
  if (!state.voice) return true
  const ok = await confirmModal({ title: 'Estás en una llamada', body: h('p', texto), confirm: 'Salir de la llamada y continuar' })
  if (ok) await voiceApi().leave()
  return ok
}
let voiceApi = () => ({ leave() {} })
export const setVoiceApi = (fn) => { voiceApi = fn } // evita un import circular con voice.js

/** Añadir una sala: unirse con un código o crear una nueva (y compartir su código). */
export function openRoomModal() {
  const { el, close } = layer('modal-bg')
  let mode = 'join'
  let created = null
  const nameIn = h('input.text', { placeholder: 'Por ejemplo: Los del fútbol (solo lo ves tú)', maxLength: 32, spellcheck: false })
  const codeIn = h('input.text', { placeholder: 'Pega aquí el código de sala', spellcheck: false })
  const body = h('div')
  const foot = h('div.modal-foot')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  async function go(code, isNew = false) {
    if (!(await leaveCallBeforeRoomChange('Al entrar en otra sala saldrás de la llamada.'))) return
    try { await window.humble.roomsAdd(code, nameIn.value.trim() || undefined, isNew) } catch (e) { roomError(e) } // la interfaz se recarga sola
  }
  function draw() {
    const tab = (id, label) => h('button.seg-item' + (mode === id ? '.active' : ''), { onclick: () => { mode = id; created = null; draw() } }, label)
    body.replaceChildren(...[
      h('h2', 'Añadir una sala'),
      h('p.muted', 'Puedes estar en varias salas a la vez, cada una con sus amigos y su historial. Nada se mezcla entre ellas.'),
      h('div.seg', tab('join', 'Unirme con un código'), tab('create', 'Crear una sala nueva')),
      h('label.field', 'Nombre de la sala', nameIn),
      mode === 'join' && h('label.field', 'Código de sala', codeIn),
      mode === 'create' && !created && h('p.muted', 'Se genera un código nuevo. Quien lo tenga podrá entrar: pásaselo solo a quien quieras. En la sala nadie manda: todo lo importante se vota entre todos.'),
      mode === 'create' && created && h('div.field', h('div.label', 'Código de la sala nueva'),
        h('div.code-box', h('code', created), h('button.btn.secondary.small', { onclick: () => navigator.clipboard.writeText(created).then(() => toast('Código copiado', 'ok')) }, 'Copiar')),
        h('p.muted', 'Cópialo y pásaselo a tus amigos. Después pulsa «Entrar en la sala».'))
    ].filter(Boolean))
    foot.replaceChildren(...[
      h('button.btn.link', { onclick: close }, 'Cancelar'),
      mode === 'join' && h('button.btn.brand', { onclick: () => codeIn.value.trim() ? go(codeIn.value) : codeIn.focus() }, 'Unirme'),
      mode === 'create' && !created && h('button.btn.brand', { onclick: async () => { created = await window.humble.roomCreate(); draw() } }, 'Generar código'),
      mode === 'create' && created && h('button.btn.green', { onclick: () => go(created, true) }, 'Entrar en la sala')
    ].filter(Boolean))
  }
  codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && codeIn.value.trim()) go(codeIn.value) })
  draw()
  el.append(h('div.modal', h('div.modal-body', body), foot))
  codeIn.focus()
}

/** Renombrar una sala (el nombre solo lo ves tú). */
export async function renameRoomFlow(r) {
  const name = await promptModal({ title: 'Renombrar la sala', label: 'Nombre (solo lo ves tú)', value: r.name, confirm: 'Guardar' })
  if (name) await window.humble.roomsRename(r.id, name).catch(roomError)
}

/** Salir de una sala, con la opción de borrar también su historial de este equipo. */
export async function leaveRoomFlow(r) {
  const wipe = h('input', { type: 'checkbox' })
  const ok = await confirmModal({
    title: `Salir de «${r.name}»`, danger: true, confirm: 'Salir de la sala',
    body: h('div',
      h('p', 'Dejarás de ver esta sala y de recibir sus mensajes. Para volver a entrar necesitarás su código.'),
      h('label.check', wipe, ' Borrar también su historial y archivos de este equipo'))
  })
  if (!ok) return
  if (r.active && !(await leaveCallBeforeRoomChange('Al salir de la sala saldrás de la llamada.'))) return
  await window.humble.roomsLeave(r.id, wipe.checked).catch(roomError)
}

// ───────────── Crear / editar un canal ─────────────
/**
 * @param {{channel?: {id,type,name}, kind?: 'text'|'voice'}} o  con `channel` se edita; sin él se crea uno de tipo `kind`.
 * @returns {Promise<{kind, name}|{remove: true}|null>}
 */
export function openChannelModal({ channel = null, kind = 'text' } = {}) {
  return new Promise((resolve) => {
    const { el, close } = layer('modal-bg')
    let done = false
    const finish = (v) => { if (done) return; done = true; close(); resolve(v) }
    el.addEventListener('dismiss', () => finish(null))
    el.addEventListener('mousedown', (e) => { if (e.target === el) finish(null) })
    let k = channel ? channel.type : kind
    const input = h('input.text', { value: channel?.name || '', maxLength: state.limits.channelName, spellcheck: false, placeholder: 'nuevo-canal' })
    const kinds = h('div.kind-pick')
    const drawKinds = () => kinds.replaceChildren(...[['text', 'hash', 'Texto', 'Mensajes, imágenes y archivos'], ['voice', 'speaker', 'Voz', 'Charla, vídeo y pantalla']].map(([id, ic, label, help]) =>
      h('button.kind' + (id === k ? '.active' : ''), { onclick: () => { k = id; drawKinds(); input.placeholder = id === 'text' ? 'nuevo-canal' : 'Nueva sala' } },
        icon(ic, 24), h('div', h('b', label), h('small', help)))))
    drawKinds()
    const go = () => { if (input.value.trim()) finish({ kind: k, name: input.value }) }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go() } })
    el.append(h('div.modal',
      h('div.modal-body',
        h('h2', channel ? 'Editar canal' : 'Crear canal'),
        !channel && h('label.field', 'Tipo de canal', kinds),
        h('label.field', 'Nombre del canal', input)),
      h('div.modal-foot',
        channel && h('button.btn.danger.left', { onclick: () => finish({ remove: true }) }, 'Eliminar canal'),
        h('button.btn.link', { onclick: () => finish(null) }, 'Cancelar'),
        h('button.btn.brand', { onclick: go }, channel ? 'Guardar' : 'Crear canal'))))
    input.focus()
    input.select()
  })
}

// ───────────── Compartir pantalla: qué y con qué calidad ─────────────
const SHARE_PRESETS = Object.values(MODES).map((m) => [m.id, m.label, m.detail])

/** @returns {Promise<{id: string|null, preset: string}|null>}  id null = elegirá el portal del sistema (Wayland). */
export async function openShareDialog({ needSource }) {
  let sources = []
  if (needSource) {
    toast('Buscando pantallas y ventanas…')
    try { sources = await window.humble.listScreens() } catch {}
    if (!sources.length) { toast('No se encontró ninguna pantalla para compartir.', 'warn'); return null }
  }
  return new Promise((resolve) => {
    const { el, close } = layer('modal-bg')
    let done = false
    let preset = modeOf(store('preset')).id // una preferencia guardada de antes («nitidez») pasa a «Óptima»
    const finish = (v) => { if (done) return; done = true; close(); resolve(v) }
    el.addEventListener('dismiss', () => finish(null))
    el.addEventListener('mousedown', (e) => { if (e.target === el) finish(null) })

    const seg = h('div.seg')
    let audioBox = null
    const drawSeg = () => seg.replaceChildren(...SHARE_PRESETS.map(([id, label, detail]) =>
      h('button.seg-item' + (id === preset ? '.active' : ''), { onclick: () => { preset = id; store('preset', id); if (id === 'cinema' && audioBox) { audioBox.checked = true; audio = true } drawSeg() } },
        h('b', label), h('small', detail))))
    drawSeg()

    const nice = (n) => n.replace(/^Entire screen$/i, 'Pantalla completa').replace(/^Screen (\d+)$/i, 'Pantalla $1')
    let audio = false
    const audioRow = state.platform === 'win32'
      ? h('label.chk', (audioBox = h('input', { type: 'checkbox', onchange: (e) => { audio = e.target.checked } })), h('span', 'Compartir también el audio del sistema ', h('small', '(experimental: usa auriculares para evitar eco)')))
      : null
    const card = (s) => h('button.src-card', { onclick: () => finish({ id: s.id, preset, audio }) }, h('img', { src: s.thumb, alt: '' }), h('span', nice(s.name)))
    el.append(h('div.modal.wide',
      h('div.modal-body',
        h('h2', 'Compartir pantalla'),
        h('h3', 'Calidad'), seg, audioRow,
        needSource
          ? [h('h3', 'Pantallas'), h('div.src-grid', ...sources.filter((s) => s.screen).map(card)),
             sources.some((s) => !s.screen) && h('h3', 'Ventanas'),
             h('div.src-grid', ...sources.filter((s) => !s.screen).map(card))]
          : h('p.muted', 'Después, el sistema te preguntará qué pantalla o ventana quieres compartir.')),
      h('div.modal-foot',
        h('button.btn.link', { onclick: () => finish(null) }, 'Cancelar'),
        !needSource && h('button.btn.brand', { onclick: () => finish({ id: null, preset, audio: false }) }, 'Continuar'))))
  })
}

// ───────────── Menú contextual (clic derecho) ─────────────
/** items: [{ label, icon?, danger?, onclick }] o 'sep' */
export function openContextMenu(x, y, items) {
  document.querySelector('.ctxmenu')?.remove()
  const menu = h('div.ctxmenu')
  for (const it of items.filter(Boolean)) {
    if (it === 'sep') { menu.append(h('div.ctx-sep')); continue }
    menu.append(h('button.ctx-item' + (it.danger ? '.danger' : ''), { onclick: () => { close(); it.onclick() } }, h('span', it.label), it.icon && icon(it.icon, 18)))
  }
  document.body.append(menu)
  menu.style.left = Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px'
  menu.style.top = Math.max(6, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px'
  const close = () => { menu.remove(); removeEventListener('mousedown', off, true); removeEventListener('keydown', onKey, true); removeEventListener('blur', close) }
  const off = (e) => { if (!menu.contains(e.target)) close() }
  const onKey = (e) => { if (e.key === 'Escape') close() }
  setTimeout(() => { addEventListener('mousedown', off, true); addEventListener('keydown', onKey, true); addEventListener('blur', close) })
  return close
}

// ───────────── Menú de volumen de un usuario ─────────────
export function openVolumeMenu(x, y, id, voice) {
  $('.ctx')?.remove()
  const m = state.byId.get(id)
  const cur = Math.round(voice.getVolume(id) * 100)
  const val = h('span.ctx-val', cur + '%')
  const range = h('input', {
    type: 'range', min: 0, max: 100, value: cur,
    oninput: () => { val.textContent = range.value + '%'; voice.setVolume(id, range.value / 100) }
  })
  const menu = h('div.ctx', { style: { left: Math.min(x, innerWidth - 230) + 'px', top: Math.min(y, innerHeight - 90) + 'px' } },
    h('div.ctx-title', m?.name || 'Usuario'),
    h('div.ctx-row', h('label', 'Volumen de usuario'), val),
    range)
  document.body.append(menu)
  const off = (e) => { if (!menu.contains(e.target)) { menu.remove(); removeEventListener('mousedown', off, true) } }
  setTimeout(() => addEventListener('mousedown', off, true))
}

// ───────────── Invitar a un amigo ─────────────
export async function openInvite() {
  const { el, close } = layer('modal-bg')
  const d = await window.humble.diag().catch(() => ({ version: '' }))
  const info = await window.humble.roomInfo().catch(() => ({ code: '' }))
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const step = (n, title, text) => h('div.step', h('div.step-n', String(n)), h('div', h('b', title), h('p', text)))
  el.append(h('div.modal',
    h('div.modal-body', h('h2', 'Invitar a un amigo'),
      h('p.muted', 'No hay cuentas: tu amigo solo necesita la aplicación y el código de la sala.'),
      step(1, 'Pásale la aplicación', 'Que la descargue de la página del proyecto (instalador de Windows o AppImage de Linux). Se actualiza sola.'),
      state.releasesUrl && h('div.code-box', h('code', state.releasesUrl), h('button.btn.secondary.small', { onclick: () => navigator.clipboard.writeText(state.releasesUrl).then(() => toast('Enlace de descarga copiado', 'ok')) }, 'Copiar')),
      step(2, 'Pásale el código de sala', 'Al abrirla por primera vez le pide el código: que lo pegue y listo. Al entrar, los miembros votan su admisión (hace falta más de la mitad); hasta entonces no ve ni escribe nada de la sala.'),
      h('div.code-box', h('code', info.code || '—'), h('button.btn.secondary.small', { onclick: () => navigator.clipboard.writeText(info.code).then(() => toast('Código de sala copiado', 'ok')) }, 'Copiar')),
      step(3, 'Misma versión para todos', `Estás usando la ${d.version ? 'versión ' + d.version : 'versión actual'}. La aplicación solo funciona con la última versión publicada: si alguien no te ve, que la actualice.`)),
    h('div.modal-foot', h('button.btn.brand', { onclick: close }, 'Entendido'))))
}

// ───────────── Ajustes ─────────────
async function buildReport(voice) {
  const line = (k, v) => `${k.padEnd(22)} ${v}`
  const d = await window.humble.diag()
  const out = [
    'Pchat ' + d.version + ' · ' + d.platform + ' ' + d.arch + ' · Electron ' + d.electron,
    line('Red P2P', { online: 'conectada', connecting: 'buscando…', offline: 'sin Internet' }[d.status.state] || d.status.state),
    line('Servicios de red', d.network),
    line('Cifrado de datos', { os: 'activo (llavero del sistema)', file: 'activo, pero SIN llavero del sistema: la clave está en un archivo junto a los datos (protege poco)', env: 'activo (clave de pruebas)' }[d.vault] || 'no'),
    ...(state.nat ? [line('Tipo de red (NAT)', { cone: 'cono (bueno)', symmetric: 'simétrico (problemático)', unknown: 'desconocido', blocked: 'UDP bloqueado' }[state.nat.type]), '                       ' + state.nat.text] : []),
    ...(d.status.mismatch ? [line('¡Atención!', 'un amigo tiene OTRA VERSIÓN de la app y no puede conectarse')] : []),
    line('Amigos conectados', d.peers.length + (d.peers.length ? '  (' + d.peers.map((p) => `${p.name} ${p.link}, ${p.app ? 'versión ' + p.app : 'versión anterior a la 0.2.2'}`).join('; ') + ')' : '')),
    line('Rendimiento', state.settings.perfAuto === false ? 'calidad automática desactivada'
      : `calidad ${perfLabel(state.perfTier ?? 3)} (nivel ${state.perfTier ?? 3} de 3)${state.perfInfo?.cpu != null ? ` · procesador ${Math.round(state.perfInfo.cpu * 100)} %` : ''}${state.perfInfo?.memFree != null ? ` · memoria libre ${Math.round(state.perfInfo.memFree * 100)} %` : ''}`),
    ...(d.rc ? [line('Control remoto', d.rc.ok ? `disponible (${d.rc.kind})` : `no disponible (${d.rc.kind}): ${d.rc.reason}`)] : []),
    line('Comprobar versión', d.update ? (d.update.ok ? `última publicada ${d.update.latest} (hace ${Math.round((Date.now() - d.update.at) / 60000)} min)` : `SIN RESPUESTA de GitHub${d.update.why ? ' (' + d.update.why + ')' : ''}: no se puede saber si hay una versión nueva`) : 'aún sin comprobar'),
    ''
  ]
  const calls = state.voice ? await voice.diagnostics() : []
  out.push(line('Llamada', state.voice ? state.channels.find((c) => c.id === state.voice.ch)?.name : 'no estás en una llamada'))
  const f = (x) => (x === null || x === undefined ? '—' : x)
  for (const c of calls) {
    const name = state.byId.get(c.id)?.name || c.id.slice(0, 6)
    const st = { connected: 'conectado', connecting: 'conectando', new: 'iniciando', disconnected: 'desconectado', failed: 'FALLIDO', closed: 'cerrado' }[c.state] || c.state
    out.push('', `· ${name}: ${st}, ${c.path}, ping ${f(c.rtt)} ms`)
    if (c.ice) {
      const t = (o) => Object.entries(o).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'ninguno'
      out.push(`    ICE ${c.ice.state} (candidatos propios: ${t(c.ice.cand)}; pares: ${t(c.ice.pairs)})`)
      if (c.tunnel || c.ice.added || c.ice.err) out.push(`    candidato del túnel: añadido ${c.ice.added} vez/veces${c.ice.err ? ', ERROR: ' + c.ice.err : ''}`)
      if (c.ice.local) out.push('    candidatos: ' + c.ice.local.join(' | '))
      out.push('    túnel por la red P2P: ' + (c.tunnel ? `ACTIVO (paquetes ↑${c.tunnel.tx} ↓${c.tunnel.rx}, descartados ${c.tunnel.drops})` : 'no activado'))
    }
    if (c.audioOut) out.push(`    audio ↑ ${f(c.audioOut.codec)} ${f(c.audioOut.kbps)} kbps${c.q ? ` · calidad ${c.q.audioLabel} (hasta ${c.q.audioKbps} kbps, se ajusta a su conexión)` : ''}`)
    if (c.q?.mode) out.push(`    pantalla: modo ${c.q.mode}${c.q.rung ? ' · peldaño ' + c.q.rung : ''}${c.q.screenAudioKbps ? ` · audio estéreo hasta ${c.q.screenAudioKbps} kbps` : ''}`)
    if (c.q && (c.q.jb || c.q.jbs)) out.push(`    amortiguador de recepción: voz ${c.q.jb || 0} ms · pantalla ${c.q.jbs || 0} ms`)
    if (c.audioIn) out.push(`    audio ↓ ${f(c.audioIn.kbps)} kbps · jitter ${f(c.audioIn.jitter)} ms · pérdida ${f(c.audioIn.lostPct)} %`)
    for (const [k, arrow] of [['videoOut', '↑'], ['videoIn', '↓']]) {
      const v = c[k]
      if (v) out.push(`    vídeo ${arrow} ${f(v.codec)} ${v.w ? v.w + 'x' + v.h : ''} ${f(v.fps)} fps ${f(v.kbps)} kbps${v.limit ? ' · limitado por ' + v.limit : ''}`)
    }
  }
  return out.join('\n')
}

/** Recorta al centro y reduce a 256 px (WebP) para que el avatar pese unos pocos KB. */
async function squareAvatar(file) {
  const bmp = await createImageBitmap(file).catch(() => { throw new Error('No se pudo leer esa imagen.') })
  const side = Math.min(bmp.width, bmp.height)
  const c = new OffscreenCanvas(256, 256)
  c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256)
  bmp.close?.()
  const blob = await c.convertToBlob({ type: 'image/webp', quality: 0.86 })
  if (blob.size > state.limits.avatar) throw new Error('La imagen pesa demasiado.')
  return await blob.arrayBuffer()
}

/** Fila con un interruptor ligado a un ajuste de la aplicación (settings.json). */
function settingSwitch(label, help, key) {
  const on = () => state.settings[key] !== false
  const btn = h('button.switch' + (on() ? '.on' : ''), { role: 'switch', 'aria-checked': String(on()), onclick: async () => {
    state.settings = await window.humble.setSettings({ [key]: !on() })
    btn.classList.toggle('on', on())
    btn.setAttribute('aria-checked', String(on()))
  } }, h('span.knob'))
  return h('div.sw-row', h('div', h('div.sw-label', label), h('div.muted', help)), btn)
}

/** Superposición de «quién habla» sobre otras ventanas: un interruptor y tres opciones sencillas (esquina, tamaño y a quién enseña). */
function overlayBox() {
  const box = h('div.ov-box')
  const set = async (patch) => { state.settings = await window.humble.setSettings(patch); draw() }
  const opts = (key, dflt, list) => h('div.ov-opts', ...list.map(([v, label]) => h('button.ov-opt' + ((state.settings[key] ?? dflt) === v ? '.on' : ''), { type: 'button', dataset: { ov: key, v }, onclick: () => set({ [key]: v }) }, label)))
  function draw() {
    const on = state.settings.overlay === true
    if (!state.overlaySupported) {
      box.replaceChildren(h('h3.sub', 'Superposición sobre otras ventanas'), h('p.muted', 'No está disponible en este sistema: en Wayland el escritorio no deja a las aplicaciones dibujar encima de otras ventanas. Funciona en Windows y en Linux con X11.'))
      return
    }
    const btn = h('button.switch' + (on ? '.on' : ''), { role: 'switch', 'aria-checked': String(on), dataset: { ov: 'overlay' }, onclick: () => set({ overlay: !on }) }, h('span.knob'))
    box.replaceChildren(
      h('h3.sub', 'Superposición sobre otras ventanas'),
      h('div.sw-row', h('div', h('div.sw-label', 'Ver quién habla encima del juego'), h('div.muted', 'Una lista pequeña en una esquina de la pantalla mientras estás en una llamada y Pchat no está delante. No recibe clics ni toma el teclado. En un juego a pantalla completa «exclusiva» puede no verse: usa la ventana sin bordes.')), btn),
      on && h('div.ov-grid',
        h('div.field', h('div.label', 'Esquina'), opts('overlayCorner', 'tr', [['tl', '↖ Arriba izquierda'], ['tr', '↗ Arriba derecha'], ['bl', '↙ Abajo izquierda'], ['br', '↘ Abajo derecha']])),
        h('div.field', h('div.label', 'Tamaño'), opts('overlaySize', 'm', [['s', 'Pequeño'], ['m', 'Mediano'], ['l', 'Grande']])),
        h('div.field', h('div.label', 'Muestra'), opts('overlayMode', 'speaking', [['speaking', 'Solo quien habla'], ['all', 'Todos los de la llamada']]))))
  }
  draw()
  return box
}

export function openSettings(voice, startTab = 'account') {
  const { el, close } = layer('settings')
  let tab = startTab
  let meterStop = null
  const closeAll = () => { close(); el.dispatchEvent(new Event('dismiss')) }
  el.addEventListener('dismiss', () => meterStop?.())

  const nav = h('nav')
  const content = h('div.st-content')
  const tabs = [['account', 'Mi cuenta'], ['room', 'Sala'], ['voice', 'Voz y vídeo'], ['notif', 'Notificaciones'], ['storage', 'Almacenamiento'], ['app', 'Aplicación'], ['diag', 'Diagnóstico'], ['about', 'Acerca de']]

  function render() {
    meterStop?.(); meterStop = null
    nav.replaceChildren(
      h('div.st-title', 'Ajustes de usuario'),
      ...tabs.map(([id, label]) => h('button.st-item' + (id === tab ? '.active' : ''), { onclick: () => { tab = id; render() } }, label))
    )
    content.replaceChildren(({ account, room, voice: voiceTab, notif, storage: storageTab, app: appTab, diag, about })[tab]())
  }

  function account() {
    const input = h('input.text', { value: state.me.name, maxLength: state.limits.name, spellcheck: false })
    const save = h('button.btn.brand', {
      onclick: async () => {
        const n = input.value.trim()
        if (!n) return
        const clash = clashes(n, state.members, state.me.id)[0]
        if (clash) return toast(`Ese nombre se parece demasiado al de «${rawName(clash)}». Elige otro para que nadie os confunda.`, 'warn', 8000)
        state.me.name = await window.humble.setName(n)
        input.value = state.me.name
        toast('Nombre actualizado', 'ok')
      }
    }, 'Guardar')
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click() })
    const file = h('input', { type: 'file', accept: 'image/*', hidden: true })
    file.addEventListener('change', async () => {
      const f = file.files[0]
      file.value = ''
      if (!f) return
      try {
        await window.humble.setAvatar(await squareAvatar(f))
        toast('Avatar actualizado', 'ok')
        render()
      } catch (e) { toast(e.message || 'No se pudo usar esa imagen.', 'warn') }
    })
    const mine = state.byId.get(state.me.id) || state.me
    return h('div',
      h('h2', 'Mi cuenta'),
      h('div.card.profile', avatar(mine, 80),
        h('div', h('div.big', state.me.name), h('div.muted', 'Tu nombre y tu avatar es lo que ven tus amigos'),
          h('div.row.tight', h('button.btn.brand.small', { onclick: () => file.click() }, 'Cambiar avatar'),
            mine.av && h('button.btn.link.small', { onclick: async () => { await window.humble.setAvatar(null); render() } }, 'Quitar')), file)),
      h('label.field', 'Nombre de usuario', h('div.row', input, save)),
      h('p.muted', 'No hay cuentas ni contraseñas: tu identidad es una clave que se crea sola en este equipo.'),
      h('h3', 'Copia de seguridad'),
      h('p.muted', 'Si cambias de PC o reinstalas, sin copia tu identidad se pierde y tus amigos te verían como otra persona.'),
      h('div.row', h('button.btn.secondary', { onclick: () => openBackup(render) }, 'Guardar una copia…'), h('span.muted', backupLine())),
      h('h3', 'Recuperación con amigos'),
      recoveryBox()
    )
  }

  function voiceTab() {
    const inSel = h('select')
    const outSel = h('select')
    const camSel = h('select')
    const bar = h('div.meter-fill')
    const preview = h('video.cam-preview', { autoplay: true, muted: true, playsinline: true })
    const none = h('div.cam-none', icon('cameraOff', 32), h('span', 'Sin cámara'))
    const camBox = h('div.cam-box', preview, none)
    let alive = true
    let camStream = null
    let meterOff = null

    const fill = (sel, devs, cur, label) => {
      sel.replaceChildren(h('option', { value: '' }, label), ...devs.map((d, i) => h('option', { value: d.deviceId, selected: d.deviceId === cur }, d.label || 'Dispositivo ' + (i + 1))))
    }
    const real = (d) => d.deviceId !== 'default' && d.deviceId !== 'communications'

    async function refresh() {
      let probe = null
      try { probe = await navigator.mediaDevices.getUserMedia({ audio: true }) } catch {}
      const devs = await navigator.mediaDevices.enumerateDevices()
      probe?.getTracks().forEach((t) => t.stop())
      if (!alive) return
      const ins = devs.filter((d) => d.kind === 'audioinput' && real(d))
      const outs = devs.filter((d) => d.kind === 'audiooutput' && real(d))
      const cams = devs.filter((d) => d.kind === 'videoinput')
      fill(inSel, ins, state.prefs.input, ins.length ? 'Predeterminado del sistema' : 'No se detecta ningún micrófono')
      fill(outSel, outs, state.prefs.output, 'Predeterminado del sistema')
      fill(camSel, cams, state.prefs.camera, cams.length ? 'Predeterminada del sistema' : 'No se detecta ninguna cámara')
    }

    async function startMeter() {
      let stream, ctx, timer
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: state.prefs.input ? { deviceId: { exact: state.prefs.input } } : true })
      } catch { return }
      if (!alive) return stream.getTracks().forEach((t) => t.stop())
      ctx = new AudioContext()
      const an = ctx.createAnalyser()
      an.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(an)
      const buf = new Uint8Array(an.fftSize)
      timer = setInterval(() => {
        an.getByteTimeDomainData(buf)
        let s = 0
        for (const v of buf) { const x = (v - 128) / 128; s += x * x }
        bar.style.width = Math.min(100, Math.sqrt(s / buf.length) * 400) + '%'
      }, 60)
      meterOff = () => { clearInterval(timer); stream.getTracks().forEach((t) => t.stop()); ctx.close(); meterOff = null }
    }

    async function startPreview() {
      camStream?.getTracks().forEach((t) => t.stop())
      camStream = null
      preview.srcObject = null
      camBox.classList.remove('on')
      try {
        camStream = await navigator.mediaDevices.getUserMedia({ video: state.prefs.camera ? { deviceId: { exact: state.prefs.camera } } : true })
        if (!alive) return camStream.getTracks().forEach((t) => t.stop())
        preview.srcObject = camStream
        camBox.classList.add('on')
      } catch { /* sin cámara o sin permiso: se queda "Sin cámara" */ }
    }

    const prevStop = meterStop
    meterStop = () => { alive = false; meterOff?.(); camStream?.getTracks().forEach((t) => t.stop()); navigator.mediaDevices.removeEventListener('devicechange', onChange); prevStop?.() }
    const onChange = async () => { await refresh(); startPreview() }
    navigator.mediaDevices.addEventListener('devicechange', onChange)

    inSel.addEventListener('change', async () => {
      state.prefs.input = inSel.value; store('input', inSel.value)
      meterOff?.(); await startMeter(); await voice.applyDevices()
    })
    outSel.addEventListener('change', () => { state.prefs.output = outSel.value; store('output', outSel.value); voice.applyDevices() })
    camSel.addEventListener('change', async () => { state.prefs.camera = camSel.value; store('camera', camSel.value); await startPreview(); voice.applyCamera() })

    refresh().then(() => { startMeter(); startPreview() })

    // Supresión de ruido, umbral de sensibilidad y pulsar para hablar
    const denoiseSel = h('select',
      h('option', { value: 'standard', selected: state.prefs.denoise === 'standard' }, 'Estándar (recomendada)'),
      h('option', { value: 'advanced', selected: state.prefs.denoise === 'advanced' }, 'Avanzada: estándar + RNNoise (ventiladores, teclados)'),
      h('option', { value: 'off', selected: state.prefs.denoise === 'off' }, 'Ninguna'))
    denoiseSel.addEventListener('change', async () => {
      state.prefs.denoise = denoiseSel.value; store('denoise', denoiseSel.value)
      meterOff?.(); await voice.applyDevices(); startMeter()
    })

    const mark = h('div.meter-mark')
    const hint = h('div.level-hint')
    const place = () => { mark.style.display = state.prefs.gate.on ? 'block' : 'none'; mark.style.left = Math.min(100, state.prefs.gate.level * 400) + '%' }
    const slider = h('input.slider', { type: 'range', min: 5, max: 100, value: Math.round(state.prefs.gate.level * 500), oninput: () => {
      state.prefs.gate.level = slider.value / 500; store('gate', state.prefs.gate); place()
    } })
    const gateSw = h('button.switch' + (state.prefs.gate.on ? '.on' : ''), { role: 'switch', onclick: () => {
      state.prefs.gate.on = !state.prefs.gate.on; store('gate', state.prefs.gate)
      gateSw.classList.toggle('on', state.prefs.gate.on); place()
    } }, h('span.knob'))
    place()

    const pttBtn = h('button.btn.secondary.small.ptt-key')
    const showPtt = () => { const k = state.prefs.ptt.key; pttBtn.textContent = k ? k.label : 'Elegir tecla'; pttBtn.classList.remove('rec') }
    const pttSw = h('button.switch' + (state.prefs.ptt.on ? '.on' : ''), { role: 'switch', onclick: () => {
      if (!state.prefs.ptt.on && !state.prefs.ptt.key) return toast('Elige primero una tecla.')
      state.prefs.ptt.on = !state.prefs.ptt.on; store('ptt', state.prefs.ptt)
      pttSw.classList.toggle('on', state.prefs.ptt.on)
      window.humble.pttConfigure({ on: state.prefs.ptt.on, hook: state.prefs.ptt.key?.hook }).then((ok) => {
        if (state.prefs.ptt.on && !ok) toast('Sin captura global del teclado (p. ej. Wayland): la tecla solo funciona con la ventana enfocada.', 'warn', 9000)
      })
    } }, h('span.knob'))
    pttBtn.addEventListener('click', async () => {
      pttBtn.textContent = 'Pulsa una tecla…'; pttBtn.classList.add('rec')
      let done = false
      const onKey = (e) => { // con la ventana enfocada también se puede asignar la tecla directamente
        if (done) return
        e.preventDefault(); e.stopPropagation(); done = true
        removeEventListener('keydown', onKey, true)
        const prev = state.prefs.ptt.key
        state.prefs.ptt.key = { code: e.code, hook: prev?.hook ?? null, label: e.code.replace(/^Key/, '').replace(/^Digit/, '') }
        store('ptt', state.prefs.ptt); showPtt()
      }
      addEventListener('keydown', onKey, true)
      const r = await window.humble.pttRecord().catch(() => null) // la tecla global (funciona fuera de la ventana)
      removeEventListener('keydown', onKey, true)
      if (r) state.prefs.ptt.key = { code: state.prefs.ptt.key?.code || null, hook: r.hook, label: r.label }
      store('ptt', state.prefs.ptt); showPtt()
      if (state.prefs.ptt.on) window.humble.pttConfigure({ on: true, hook: state.prefs.ptt.key?.hook })
    })
    showPtt()

    // Aviso de nivel del micrófono (bajo, correcto, saturado) a partir de los picos de los últimos segundos
    let peak = 0
    let hintAt = 0
    const levelLoop = setInterval(() => {
      const l = voice.micLevel()
      peak = Math.max(peak * 0.995, l)
      if (performance.now() - hintAt < 700) return
      hintAt = performance.now()
      if (!meterOff) return hint.replaceChildren()
      const [msg, warn] = peak < 0.015 ? ['No se oye nada: habla un poco o comprueba que el micrófono no esté silenciado.', true]
        : peak < 0.06 ? ['Se oye muy bajo: acércate al micrófono o sube su volumen en el sistema.', true]
        : peak > 0.6 ? ['Está saturando: baja el volumen del micrófono en el sistema.', true]
        : ['Nivel correcto.', false]
      hint.textContent = msg
      hint.classList.toggle('warn', warn)
    }, 100)
    const prevStop2 = meterStop
    meterStop = () => { clearInterval(levelLoop); prevStop2?.() }

    return h('div',
      h('h2', 'Voz y vídeo'),
      h('p.muted', 'Todo viene configurado: se usan los dispositivos predeterminados del sistema y, si conectas o desconectas unos auriculares, la app se adapta sola.'),
      h('label.field', 'Dispositivo de entrada (micrófono)', inSel),
      h('label.field', 'Dispositivo de salida (altavoces o auriculares)', outSel),
      h('div.field', h('div.label', 'Prueba de micrófono'), h('div.meter', bar, mark), hint),
      h('label.field', 'Supresión de ruido', denoiseSel),
      h('div.sw-row', h('div', h('div.sw-label', 'Umbral de sensibilidad'), h('div.muted', 'Solo se transmite cuando hablas por encima de la marca blanca. Útil si tu micrófono capta ruido de fondo.'), slider), gateSw),
      h('div.sw-row', h('div', h('div.sw-label', 'Pulsar para hablar'), h('div.muted', 'El micrófono solo transmite mientras mantienes la tecla elegida, aunque la app esté en segundo plano (no en Wayland).')),
        h('div.row', pttBtn, pttSw)),
      h('label.field', 'Cámara', camSel),
      camBox,
      h('p.muted', 'Cancelación de eco y control automático de ganancia: activados.'),
      overlayBox(),
      h('h3.sub', 'Inactividad en una llamada'),
      settingSwitch('Silenciar tras 30 minutos sin actividad', 'Si no tocas el ordenador ni hablas durante 30 minutos, se silencia tu micrófono. Al volver, lo activas tú.', 'afkMute'),
      settingSwitch('Salir de la llamada tras 1 hora sin actividad', 'Te avisa 5 minutos antes. Solo actúa si el sistema puede saber que de verdad llevas una hora sin tocar nada.', 'afkLeave'))
  }

  function notif() {
    const sw = (label, help, key, storeKey) => {
      const btn = h('button.switch' + (state.notify[key] ? '.on' : ''), { role: 'switch', 'aria-checked': String(state.notify[key]), onclick: () => {
        state.notify[key] = !state.notify[key]
        store(storeKey, state.notify[key])
        btn.classList.toggle('on', state.notify[key])
        btn.setAttribute('aria-checked', String(state.notify[key]))
      } }, h('span.knob'))
      return h('div.sw-row', h('div', h('div.sw-label', label), h('div.muted', help)), btn)
    }
    return h('div', h('h2', 'Notificaciones'),
      sw('Avisos de escritorio', 'Un aviso del sistema cuando alguien escribe y no estás mirando la app.', 'desktop', 'notifyDesktop'),
      sw('Sonidos de mensajes', 'Un sonido suave al recibir menciones o mensajes con la app en segundo plano.', 'sounds', 'notifySounds'),
      h('p.muted', 'Las menciones (@tu nombre) siempre te marcan el canal en rojo, salvo en lo que hayas silenciado.'),
      h('h3', 'Silenciados'),
      mutedList())
  }

  /** Salas, canales y directos silenciados (clic derecho en uno de ellos para cambiarlo); aquí se pueden quitar de golpe. */
  function mutedList() {
    const entries = Object.entries(state.mutes).filter(([k]) => state.rooms.some((r) => r.id === k.split('|')[0]))
    if (!entries.length) return h('p.muted', 'Nada silenciado. Pulsa con el botón derecho sobre una sala, un canal o un mensaje directo para elegir qué te avisa.')
    const nameOf = (k) => {
      const [room, ch] = k.split('|')
      const r = state.rooms.find((x) => x.id === room)
      const own = room === state.roomId
      const what = !ch ? '' : ch.startsWith('dm:') ? ' · directo con ' + (own ? member(ch.slice(3)).name : 'alguien') : ' · ' + (own && channel(ch) ? '#' + channel(ch).name : 'un canal')
      return (r?.name || 'Sala') + what
    }
    return h('div', ...entries.map(([k, level]) => h('div.mute-row', h('span', nameOf(k)), h('span.muted', LEVEL_LABEL[level] ?? ''),
      h('button.btn.secondary.small', { onclick: () => { setMute(k.split('|')[0], k.split('|')[1] || null, null); render() } }, 'Quitar'))))
  }

  function diag() {
    const box = h('pre.diag', 'Recopilando…')
    const copy = h('button.btn.brand', {
      onclick: () => navigator.clipboard.writeText(box.textContent).then(() => toast('Informe copiado', 'ok'), () => toast('No se pudo copiar', 'warn'))
    }, 'Copiar informe')
    const nat = h('button.btn.secondary', { onclick: async () => { nat.disabled = true; nat.textContent = 'Comprobando…'; state.nat = await window.humble.natCheck().catch(() => null); nat.disabled = false; nat.textContent = 'Comprobar mi red' } }, 'Comprobar mi red')
    let timer = null
    const refresh = async () => {
      if (!box.isConnected) return clearInterval(timer)
      try { box.textContent = await buildReport(voice) } catch (e) { box.textContent = 'No se pudo generar el informe: ' + e.message }
    }
    timer = setInterval(refresh, 2000)
    const prevStop = meterStop
    meterStop = () => { clearInterval(timer); prevStop?.() }
    setTimeout(refresh, 50) // tras insertar el panel en el DOM
    return h('div', h('h2', 'Diagnóstico'),
      h('p.muted', 'Estado de la red y de las llamadas, útil para saber por qué algo no va bien. No incluye IPs ni mensajes.'),
      box, h('div.row', copy, nat))
  }

  // ── Sala: huella, código, cambiar de sala ──
  function room() {
    const box = h('div')
    ;(async () => {
      const info = await window.humble.roomInfo()
      const me = state.rooms.find((r) => r.active) || { id: info.id, name: info.name || state.server }
      let shown = false
      const code = h('code', '•'.repeat(32))
      const toggle = h('button.btn.secondary.small', { onclick: () => { shown = !shown; code.textContent = shown ? info.code : '•'.repeat(32); toggle.textContent = shown ? 'Ocultar' : 'Mostrar' } }, 'Mostrar')
      const copy = h('button.btn.brand.small', { onclick: () => navigator.clipboard.writeText(info.code).then(() => toast('Código de sala copiado', 'ok')) }, 'Copiar')
      const nameIn = h('input.text', { value: me.name, maxLength: 32, spellcheck: false })
      const save = h('button.btn.brand', { onclick: async () => { const n = nameIn.value.trim(); if (n) { await window.humble.roomsRename(me.id, n).catch(roomError); toast('Nombre guardado', 'ok') } } }, 'Guardar')
      box.replaceChildren(...[
        h('h2', 'Sala'),
        h('p.muted', 'La sala es el grupo de amigos al que te conectas. Quien tenga el código puede entrar. Puedes estar en varias a la vez: cámbiate de una a otra desde la barra de la izquierda.'),
        !info.envKey && h('label.field', 'Nombre de esta sala (solo lo ves tú)', h('div.row', nameIn, save)),
        h('div.field', h('div.label', 'Huella de la sala'), h('div.fp', info.fingerprint), h('p.muted', 'Si tus amigos ven la misma huella, estáis en la misma sala.')),
        h('div.field', h('div.label', 'Código de sala'), h('div.code-box', code, toggle, copy), h('p.muted', 'Quien lo tenga puede pedir entrar, pero solo entra si los miembros lo aprueban por votación. Cambia solo cuando se echa a alguien.')),
        h('div.field', h('div.row', h('button.btn.secondary', { onclick: () => openGov() }, 'Votaciones de la sala…')),
          h('p.muted', 'En la sala nadie manda: admitir, callar, silenciar o echar a alguien lo decide la mayoría. Puedes elegir un representante que vote por ti cuando no estés conectado.')),
        info.envKey && h('p.muted', 'La sala está fijada por la variable HUMBLECHAT_KEY y no se puede cambiar desde aquí.'),
        !info.envKey && h('div.field', h('div.row', h('button.btn.secondary', { onclick: () => openRoomModal() }, 'Añadir otra sala…'), h('button.btn.secondary', { onclick: () => leaveRoomFlow(me) }, 'Salir de esta sala…')),
          h('p.muted', 'Si alguien ya no debe estar, se vota (pulsa su nombre → «Proponer una sanción»): al echarlo la llave de la sala cambia sola y él se queda fuera. El historial de cada sala se guarda solo en tu equipo.'))
      ].filter(Boolean))
    })()
    return box
  }

  // ── Almacenamiento: lo que ocupan fotos y archivos (el texto no cuenta) ──
  /** Exportar el historial de la sala activa: una carpeta con index.html (legible en cualquier navegador) e historial.json. */
  function exportBox() {
    const files = h('input', { type: 'checkbox', checked: true })
    const out = h('p.muted')
    const go = h('button.btn.secondary', { onclick: async () => {
      go.disabled = true
      out.textContent = 'Exportando…'
      try {
        const r = await window.humble.exportRoom(files.checked)
        out.textContent = r?.ok ? `Listo: ${r.messages} mensajes${r.files ? ` y ${r.files} archivos` : ''} en ${r.dir}` : ''
      } catch (e) { out.textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }
      go.disabled = false
    } }, 'Exportar esta sala…')
    return h('div.field',
      h('h3', 'Exportar el historial'),
      h('p.muted', 'Guarda en una carpeta una copia legible de lo que hay en este equipo de la sala activa y de tus mensajes directos: un index.html que se abre en cualquier navegador y un historial.json. Sirve para guardarlo o llevártelo; no cambia nada de la sala.'),
      h('label.row', files, h('span', 'Incluir los archivos y fotos que tengo guardados')),
      h('div.row', go), out)
  }

  function storageTab() {
    const box = h('div')
    const gb = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB')
    const draw = (i) => box.replaceChildren(
      h('h2', 'Almacenamiento'),
      h('p.muted', `Las fotos y los archivos comparten un espacio de ${gb(i.budget)} en este equipo (es el mismo para todos). El texto se guarda siempre y casi no ocupa. Al llenarse, se borran en tu equipo los originales que llevan más tiempo sin abrirse; el mensaje y su miniatura se quedan, y el original se vuelve a bajar si alguien lo tiene cuando lo abres. Nunca se borran los mensajes fijados ni los avatares.`),
      h('div.field', h('div.label', `${gb(i.used)} de ${gb(i.budget)}`), h('div.f-bar.wide', h('i', { style: { width: Math.min(100, Math.round((i.used / i.budget) * 100)) + '%' } }))),
      ...i.rooms.map((r) => h('div.kv', h('span', r.name), h('b', gb(r.bytes)))),
      h('div.field', h('button.btn.secondary', { onclick: async () => { const r = await window.humble.storageFree().catch(() => null); if (r) { draw(r); toast(r.freed ? `Se han liberado ${gb(r.freed)}` : 'No había nada que liberar', 'ok') } } }, 'Liberar espacio'),
        h('p.muted', 'Libera la mitad de lo que ocupan ahora los originales que más tiempo llevan sin abrirse.')),
      exportBox())
    window.humble.storageInfo().then(draw).catch(() => box.replaceChildren(h('p.muted', 'No se pudo leer el almacenamiento.')))
    return box
  }

  // ── Aplicación: bandeja, inicio, actualizaciones ──
  function appTab() {
    const sw = (label, help, key) => {
      const on = () => state.settings[key]
      const btn = h('button.switch' + (on() ? '.on' : ''), { role: 'switch', 'aria-checked': String(on()), onclick: async () => {
        state.settings = await window.humble.setSettings({ [key]: !on() })
        btn.classList.toggle('on', !!on())
        btn.setAttribute('aria-checked', String(on()))
      } }, h('span.knob'))
      return h('div.sw-row', h('div', h('div.sw-label', label), h('div.muted', help)), btn)
    }
    return h('div', h('h2', 'Aplicación'),
      sw('Seguir en la bandeja al cerrar la ventana', 'La aplicación (y tu llamada) sigue abierta; se sale desde el icono de la bandeja. Solo si tu escritorio tiene bandeja.', 'tray'),
      sw('Iniciar con el sistema', 'Se abre sola al encender el ordenador, en segundo plano.', 'autostart'),
      sw('Vistas previas de enlaces', 'Al enviar un enlace, se añade su título y descripción para todos. Solo tu equipo visita la página, una vez.', 'linkPreviews'),
      sw('Ajustar la calidad según lo holgado que vaya tu equipo', 'Si tu ordenador va justo, la aplicación baja sola la calidad del vídeo que envías y quita efectos visuales; cuando vuelve a ir holgado, la sube. No tienes que hacer nada.', 'perfAuto'),
      h('h3.sub', 'Jugar juntos'),
      sw('Compartir mis latencias con la sala', 'Para recomendar quién debería alojar una partida, tu equipo cuenta a los demás cuánto tarda en llegar a cada uno y lo cargado que va (solo esos números). Si lo desactivas, tus amigos no podrán contar contigo en la recomendación; tú sigues viendo la tuya.', 'latShare'),
      sw('Avisarme de mis servidores de juego', 'Pchat mira qué puertos escucha tu equipo (solo mira, nada sale de él) y, cuando ve abierto el servidor de un juego conocido (Minecraft, Terraria, Valheim…), te propone compartirlo con la sala. Si lo desactivas, puedes seguir compartiendo a mano desde «Jugar juntos».', 'portsDetect'),
      sw('Mostrar los puertos que comparten mis amigos', 'Si lo desactivas, no verás las ofertas de «Jugar juntos». Aunque lo tengas activado, nunca se abre nada en tu equipo si no pulsas «Usar».', 'portsAccept'),
      h('h3.sub', 'Control remoto de pantalla'),
      state.rcClipHost
        ? sw('Ofrecer copiar y pegar texto', 'Cuando alguien te pida manejar tu pantalla, el aviso de permiso incluirá una casilla para dejarle pasar también texto del portapapeles (la puedes desmarcar en cada sesión). Desactivado, nunca se comparte.', 'rcClipboard')
        : h('div.sw-row', h('div', h('div.sw-label', 'Ofrecer copiar y pegar texto'), h('div.muted', 'No disponible en Wayland: el escritorio solo deja escribir en el portapapeles a la ventana que tiene el foco, y mientras te controlan no tienes Pchat delante. Tú sí puedes usarlo como controlador si el otro equipo es Windows o Linux con X11.'))),
      h('div.sw-row', h('div', h('div.sw-label', 'Versión ' + state.version), h('div.muted', 'Las actualizaciones son obligatorias: Pchat solo funciona con la última versión. Solo se consultan las publicaciones públicas del proyecto.')),
        h('button.btn.secondary.small', { onclick: () => { window.humble.updateCheck(); toast('Buscando actualizaciones…') } }, 'Buscar ahora')))
  }

  function about() {
    const peers = state.members.filter((m) => m.online && m.id !== state.me.id)
    const label = { online: 'Conectado a la red', connecting: 'Buscando a tus amigos…', offline: 'Sin conexión a Internet' }[state.status.state]
    return h('div',
      h('h2', 'Acerca de'),
      h('div.card',
        h('div.kv', h('span', 'Red'), h('b', label)),
        h('div.kv', h('span', 'Amigos conectados'), h('b', String(peers.length))),
        h('div.kv', h('span', 'Tu ID'), h('code.inline', state.me.id.slice(0, 16)))),
      h('p.muted', 'Tu ID es tu identidad: una clave que se crea sola en este equipo (no hay cuentas ni contraseñas). Firma todo lo que escribes, así nadie puede hacerse pasar por ti. Si borras los datos de la aplicación, tendrás otro ID.'),
      h('p.muted', 'No hay servidor: las apps se encuentran en una red P2P y se conectan directamente entre ellas. El historial se guarda en cada equipo y se sincroniza al coincidir.')
    )
  }

  el.append(
    h('div.st-side', nav),
    h('div.st-main', content, h('button.st-close', { onclick: closeAll, title: 'Cerrar (Esc)' }, h('span.circle', icon('close', 18)), h('span.esc', 'ESC')))
  )
  render()
  const off = bus.on('status', () => { if (tab === 'about' && el.isConnected) render() })
  el.addEventListener('dismiss', off)
}
