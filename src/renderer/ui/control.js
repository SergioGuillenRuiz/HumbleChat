// Control remoto de pantalla (interfaz). Dos papeles:
//  · CONTROLADOR: ves la pantalla de otra persona y le pides manejarla. Mientras te lo conceda, el ratón y el teclado que usas sobre su
//    vídeo viajan hasta su equipo (por el proceso principal, que valida todo). La lógica pura está en rclogic.js.
//  · ANFITRIÓN: cuando alguien maneja tu pantalla se te dice aquí y puedes pararlo. El permiso NO se da desde esta interfaz: sale de un
//    diálogo nativo del sistema (rcmain.js) que esta página no puede ver, contestar ni falsear.
import { h } from '../util.js'
import { state, bus, member } from '../state.js'
import { toast } from './overlays.js'
import { contentRect, toUnit, wheelSteps, mouseButton, isExitChord, EventQueue, Held, whyText } from '../rclogic.js'

export const rc = {
  client: { state: 'idle', host: null, clip: false },
  host: { state: 'idle', name: '' }
}
const SHORTCUT = 'Ctrl+Alt+Mayús+Esc'

let videoEl = null // el <video> de la pantalla que se mira (lo pone voiceview.js)
let cap = null // captura activa: { q, held, last, timer, off }

export function attachVideo(v) { videoEl = v }

const nameOf = (id) => (id ? member(id).name : 'La persona')

/** Estados que manda el proceso principal (rcmain.js → mensaje «rc»). */
export function onRc(msg) {
  if (msg.role === 'client') {
    if (msg.note) { // el anfitrión avisa de que Windows no deja manejar la ventana de delante (o ya sí); la sesión sigue
      toast(msg.note === 'blocked'
        ? `Windows no deja manejar la ventana que hay delante en el equipo de ${nameOf(msg.host)} (es de administrador o es la pantalla de permisos). Tiene que manejarla ella.`
        : 'Ya se puede volver a manejar: la ventana de delante deja pasar la entrada.', msg.note === 'blocked' ? 'warn' : 'ok', msg.note === 'blocked' ? 9000 : 4000)
      return
    }
    if (msg.clipGot) { toast(`Portapapeles de ${nameOf(msg.host)} copiado (${msg.clipGot} caracteres): ya puedes pegarlo aquí.`, 'ok', 5000); return }
    const was = rc.client.state
    rc.client = { state: msg.state, host: msg.host || rc.client.host, clip: msg.state === 'active' ? (msg.clip ?? rc.client.clip) === true : false }
    if (msg.state === 'active') startCapture()
    else stopCapture()
    if (msg.state === 'idle' && msg.why && was !== 'idle') toast(whyText(msg.why, nameOf(msg.host)), msg.why === 'stop' ? 'info' : 'warn', 6000)
    else if (msg.state === 'active') toast(`Controlas la pantalla de ${nameOf(msg.host)}. Para soltarlo: ${SHORTCUT}.`, 'ok', 7000)
  } else if (msg.role === 'host') {
    if (msg.clipEvent) { // la otra persona ha tocado tu portapapeles: se te dice siempre
      toast(msg.clipEvent === 'in' ? `${rc.host.name || 'Alguien'} ha pegado texto en tu portapapeles (${msg.chars} caracteres).` : `${rc.host.name || 'Alguien'} ha copiado el texto de tu portapapeles.`, 'warn', 6000)
      return
    }
    if (msg.note) { // Windows no deja que la otra persona maneje la ventana de delante
      toast(msg.note === 'blocked' ? `Windows no deja que ${rc.host.name || 'la otra persona'} maneje la ventana que tienes delante (es de administrador o es la pantalla de permisos): tendrás que manejarla tú.` : 'La ventana de delante vuelve a poder manejarse.', msg.note === 'blocked' ? 'warn' : 'info', 8000)
      return
    }
    const was = rc.host.state
    rc.host = { state: msg.state, name: msg.name || rc.host.name }
    if (msg.state === 'active') toast(`${rc.host.name || 'Alguien'} controla ahora tu pantalla. Para cortarlo: ${SHORTCUT}.`, 'warn', 8000)
    else if (msg.state === 'idle' && was === 'active') toast('El control remoto de tu pantalla ha terminado.', 'info', 6000)
    else if (msg.state === 'idle' && was === 'asking' && msg.why === 'timeout') toast('La petición de control remoto caducó sin respuesta.', 'info')
  }
  bus.emit('streams')
}

/** Pide manejar la pantalla de `hostId`. */
export async function requestControl(hostId) {
  try {
    if (!(await window.humble.rcRequest(hostId))) toast('No se pudo enviar la petición (¿sigues conectado con esa persona?).', 'warn')
  } catch { toast('No se pudo enviar la petición.', 'warn') }
}
export const releaseControl = () => window.humble.rcStop().catch(() => {})
// Portapapeles de texto: el texto no pasa por esta página (lo lee y lo escribe el proceso principal); aquí solo se pulsa y se avisa
async function sendClip() {
  const ok = await window.humble.rcClipPush().catch(() => false)
  toast(ok ? 'Texto enviado. Pégalo allí con Ctrl+V.' : 'No se pudo enviar: copia antes un texto y espera un momento entre envíos.', ok ? 'ok' : 'warn')
}
async function getClip() {
  const ok = await window.humble.rcClipPull().catch(() => false)
  toast(ok ? 'Pidiendo su portapapeles…' : 'No se puede pedir ahora: espera un momento entre peticiones.', ok ? 'info' : 'warn', 3000)
}
export const stopHosting = () => window.humble.rcHostStop().catch(() => {})

/** Botón del control remoto para la barra de la pantalla que se mira. */
export function controlButton(hostId) {
  const c = rc.client
  if (c.state === 'active' && c.host === hostId) {
    const release = h('button.lb-btn.rc-release', { onclick: releaseControl, tip: `Soltar el control (${SHORTCUT})` }, 'Soltar control')
    if (!c.clip) return release
    return h('div.rc-ctl', release,
      h('button.lb-btn.rc-clip', { onclick: sendClip, tip: 'Envía el texto que has copiado aquí al portapapeles de la otra persona; luego pégalo allí con Ctrl+V' }, 'Enviar mi portapapeles'),
      h('button.lb-btn.rc-clip', { onclick: getClip, tip: 'Trae el texto que ha copiado la otra persona a tu portapapeles' }, 'Traer el suyo'))
  }
  if (c.state === 'asking' && c.host === hostId) return h('button.lb-btn', { onclick: releaseControl }, 'Esperando permiso… (cancelar)')
  if (c.state !== 'idle' || hostId === state.me.id || !state.rcAvail.get(hostId) || state.gov?.policy?.control === false) return null
  return h('button.lb-btn.rc-ask', { onclick: () => requestControl(hostId), tip: 'Pide a esta persona que te deje manejar su pantalla. Ella tendrá que aceptarlo' }, 'Pedir control')
}

/** Franja para quien comparte cuando alguien maneja su pantalla. */
export function hostStrip() {
  if (rc.host.state !== 'active') return null
  return h('div.rc-host', h('span.rc-dot'), h('b', `${rc.host.name || 'Alguien'} está controlando tu pantalla`), h('span.muted', `Para cortarlo ya: ${SHORTCUT}`), h('button.btn.danger.small', { onclick: stopHosting }, 'Detener'))
}

/** Si dejas de ver esa pantalla, se suelta el control. */
export function guardWatching(watched) {
  if (rc.client.state === 'active' && rc.client.host !== watched) releaseControl()
}

// ───────────── Captura de ratón y teclado ─────────────
function rectOf() {
  const v = videoEl
  if (!v || !v.videoWidth) return null
  const b = v.getBoundingClientRect()
  return { box: b, rect: contentRect(b.width, b.height, v.videoWidth, v.videoHeight) }
}
function unitOf(e, clamp = false) {
  const r = rectOf()
  return r ? toUnit(e.clientX - r.box.left, e.clientY - r.box.top, r.rect, clamp) : null
}

function startCapture() {
  stopCapture()
  if (!videoEl) return
  const c = { q: new EventQueue(), held: new Held(), last: { x: 0.5, y: 0.5 }, timer: null, off: [] }
  const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); c.off.push(() => target.removeEventListener(type, fn, opts)) }
  on(videoEl, 'mousemove', (e) => { const u = unitOf(e); if (u) { c.q.move(u.x, u.y); c.last = u } })
  on(videoEl, 'mousedown', (e) => {
    const b = mouseButton(e.button); const u = unitOf(e)
    e.preventDefault()
    if (b === null || !u) return
    c.held.btnDown(b, u.x, u.y)
    c.q.push({ e: 'd', b, x: u.x, y: u.y })
  })
  on(window, 'mouseup', (e) => {
    const b = mouseButton(e.button)
    if (b === null || !c.held.btnUp(b)) return
    const u = unitOf(e, true) || c.last // soltar fuera de la imagen: se suelta en el borde
    c.q.push({ e: 'u', b, x: u.x, y: u.y })
  }, true)
  on(videoEl, 'wheel', (e) => {
    e.preventDefault()
    const dx = wheelSteps(e.deltaX, e.deltaMode); const dy = wheelSteps(e.deltaY, e.deltaMode)
    if (dx || dy) c.q.push({ e: 'w', dx, dy })
  }, { passive: false })
  on(videoEl, 'contextmenu', (e) => e.preventDefault())
  const key = (down) => (e) => {
    if (e.isComposing || !e.code) return
    if (isExitChord(e)) { if (down) { e.preventDefault(); e.stopImmediatePropagation(); releaseControl() } return }
    e.preventDefault(); e.stopImmediatePropagation() // todo el teclado es del otro equipo mientras dure
    if (down) { c.held.keyDown(e.code); c.q.push({ e: 'k', c: e.code, d: 1 }) } else if (c.held.keyUp(e.code)) c.q.push({ e: 'k', c: e.code, d: 0 })
  }
  on(window, 'keydown', key(true), true)
  on(window, 'keyup', key(false), true)
  const letGo = () => { for (const ev of c.held.releaseAll(c.last)) c.q.push(ev); flush() } // se pierde el foco: no queda nada pulsado allí
  on(window, 'blur', letGo)
  on(document, 'visibilitychange', () => { if (document.hidden) letGo() })
  const flush = () => { const evs = c.q.drain(); if (evs.length) window.humble.rcInput(evs).catch(() => {}) }
  c.timer = setInterval(flush, 16)
  c.off.push(() => clearInterval(c.timer))
  cap = c
  document.body.classList.add('rc-controlling')
}

function stopCapture() {
  if (!cap) return
  const c = cap
  cap = null
  for (const off of c.off) { try { off() } catch {} }
  document.body.classList.remove('rc-controlling')
}

/** ¿Estás controlando ahora la pantalla de esa persona? */
export const controlling = (id) => rc.client.state === 'active' && rc.client.host === id
