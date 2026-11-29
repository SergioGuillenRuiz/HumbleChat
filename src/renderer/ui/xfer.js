// Envío directo de archivos grandes (core/xfer.js): lo que no cabe en un adjunto normal no pasa por la sala. Quien lo envía lo ofrece
// a quien elija; quien acepta lo recibe directamente en su carpeta de descargas. Aquí: la ventana para ofrecerlo y las tarjetas de
// oferta y progreso.
import { h, fmtBytes, fill } from '../util.js'
import { icon } from '../icons.js'
import { state, member } from '../state.js'
import { layer, toast } from './overlays.js'
import { play } from '../sounds.js'

const fail = (e) => toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn', 8000)
let box = null
const cards = new Map() // clave -> { el, timer }

export function mountXfer() {
  box = h('div#xfers')
  document.body.append(box)
}

/** Ventana para ofrecer un archivo grande (o, en un directo, cualquier archivo): se elige quién puede recibirlo. */
export function offerBig(file, ctx) {
  const path = window.humble.pathOf(file)
  if (!path) return toast('Ese archivo no está en tu disco (¿pegado desde el portapapeles?): guárdalo y arrástralo desde su carpeta.', 'warn', 8000)
  const dm = !!ctx.dm
  const people = dm ? [member(ctx.dm)].filter((m) => m.online) : state.members.filter((m) => m.online && m.id !== state.me.id)
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const checks = people.map((m) => ({ m, box: h('input', { type: 'checkbox', checked: true }) }))
  const go = h('button.btn.brand', { disabled: !people.length, onclick: async () => {
    const to = checks.filter((c) => c.box.checked).map((c) => c.m.id)
    if (!to.length) return toast('Elige a quién se lo ofreces.', 'warn')
    try { await window.humble.xferOffer(to, path, ctx); close(); toast('Oferta enviada. Quien la acepte lo recibirá directamente.', 'ok') } catch (e) { fail(e) }
  } }, 'Ofrecer el archivo')
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', dm ? 'Enviar un archivo' : 'Archivo grande: envío directo'),
      h('p.muted', `«${file.name}» pesa ${fmtBytes(file.size)}${dm ? '' : ` (un adjunto normal pesa como mucho ${fmtBytes(state.limits.blob)})`}. Se envía directamente desde tu equipo a quien lo acepte, sin pasar por la sala ni ocupar espacio: en el historial solo queda un aviso corto. Tiene que haber conectado quien lo reciba, y tu equipo tiene que seguir abierto mientras se envía.`),
      people.length ? h('div.field', h('div.label', 'Quién puede recibirlo'), ...checks.map((c) => h('label.check', c.box, ' ' + c.m.name))) : h('p.gov-why', dm ? 'Esa persona no está conectada ahora mismo.' : 'No hay nadie conectado ahora mismo.')),
    h('div.modal-foot', h('button.btn.link', { onclick: close }, 'Cancelar'), go)))
}

const stateText = {
  offered: 'esperando a que lo acepte', refused: 'no lo ha querido', expired: 'no ha respondido', cancelled: 'cancelado',
  finishing: 'comprobando que llegó bien…', done: 'entregado', failed: 'no se pudo enviar'
}

function card(key, ttl) {
  let c = cards.get(key)
  if (!c) { c = { el: h('div.xfer'), timer: null }; cards.set(key, c); box.append(c.el) }
  clearTimeout(c.timer)
  if (ttl) c.timer = setTimeout(() => { c.el.remove(); cards.delete(key) }, ttl)
  return c
}

const bar = (frac) => h('div.f-bar.wide', h('i', { style: { width: Math.min(100, Math.round(frac * 100)) + '%' } }))
const close = (key) => h('button.pend-x', { tip: 'Cerrar', onclick: () => { const c = cards.get(key); c?.el.remove(); cards.delete(key) } }, icon('close', 14))

/** Cada novedad de un envío o una recepción (llega desde core/xfer.js). */
export function onXfer(ev) {
  if (!box) return
  const who = ev.peerName
  if (ev.kind === 'offer') {
    const key = 'in:' + ev.id
    const c = card(key)
    fill(c.el, h('div.x-title', icon('download', 18), h('b', `${who} quiere enviarte un archivo`)),
      h('div.x-name', `«${ev.name}» · ${fmtBytes(ev.size)}`),
      h('div.muted', 'Se guardará directamente en tu carpeta de descargas.'),
      h('div.x-actions',
        h('button.btn.green.small', { onclick: async () => { const ok = await window.humble.xferAccept(ev.id).catch(() => false); if (!ok) { toast('Ya no se puede aceptar (¿lo canceló?).', 'warn'); close(key).click() } } }, 'Aceptar'),
        h('button.btn.secondary.small', { onclick: () => { window.humble.xferReject(ev.id); close(key).click() } }, 'Rechazar')))
    if (state.notify.sounds) play('message')
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title: 'Te quieren enviar un archivo', body: `${who}: «${ev.name}» (${fmtBytes(ev.size)})`, ch: state.view.ch }).catch(() => {})
    return
  }
  const key = (ev.kind === 'in' ? 'in:' : 'out:') + ev.id + (ev.kind === 'out' ? ':' + ev.peer : '')
  const active = ['offered', 'sending', 'receiving'].includes(ev.state)
  const c = card(key, active || ev.state === 'finishing' ? 0 : ev.state === 'done' ? 30000 : 15000)
  const frac = ev.size ? (ev.kind === 'in' ? ev.got : ev.sent) / ev.size : 0
  const head = ev.kind === 'in' ? `Recibiendo de ${who}` : `Enviando a ${who}`
  const finished = !active && ev.state !== 'finishing'
  fill(c.el,
    h('div.x-title', icon(ev.kind === 'in' ? 'download' : 'file', 18), h('b', finished && ev.kind === 'in' && ev.state === 'done' ? `Recibido de ${who}` : head), finished && close(key)),
    h('div.x-name', `«${ev.name}» · ${fmtBytes(ev.size)}`),
    ['sending', 'receiving'].includes(ev.state) && bar(frac),
    ['sending', 'receiving'].includes(ev.state) && h('div.muted', `${fmtBytes(ev.kind === 'in' ? ev.got : ev.sent)} de ${fmtBytes(ev.size)} · ${Math.round(frac * 100)} %`),
    ev.kind === 'in' && ev.state === 'done' && h('div.muted', 'Guardado en tu carpeta de descargas.'),
    ev.kind === 'in' && ev.state === 'done' && h('div.x-actions', h('button.btn.secondary.small', { onclick: () => window.humble.xferShow(ev.path) }, 'Mostrar en la carpeta')),
    ev.kind === 'in' && ev.state !== 'done' && !active && h('div.muted', ev.why || stateText[ev.state] || ''),
    ev.kind === 'out' && ev.state !== 'sending' && h('div.muted', ev.why || stateText[ev.state] || ''),
    active && h('div.x-actions', h('button.btn.secondary.small', { onclick: () => window.humble.xferCancel(ev.id) }, 'Cancelar')))
}
