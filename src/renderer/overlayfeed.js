// Superposición de «quién habla»: aquí se calcula qué filas enseñar (overlaylogic.js, pura) y se le mandan al proceso principal, que las
// pinta en una ventanita aparte (src/main/overlay.js). Solo manda algo si el ajuste está activo, hay llamada y el sistema lo admite.
import { state, bus } from './state.js'
import { colorFor } from './util.js'
import { overlayRows, OVERLAY, pick } from './overlaylogic.js'

let held = new Map()
let last = ''
let sentAny = false

function compute() {
  const s = state.settings || {}
  if (!state.overlaySupported || s.overlay !== true || !state.voice) return null
  const r = overlayRows({ members: state.members, ch: state.voice.ch, speaking: state.speaking, mode: pick(s.overlayMode, OVERLAY.modes, 'speaking'), now: Date.now(), held, colorOf: colorFor })
  held = r.held
  return r.rows.length ? { rows: r.rows, more: r.more } : null
}

function push() {
  const u = compute()
  const key = JSON.stringify(u)
  if (key === last && sentAny) return
  last = key
  sentAny = true
  window.humble.overlayUpdate(u).catch(() => {})
}

export function startOverlayFeed() {
  for (const evt of ['speaking', 'voice', 'members', 'settings']) bus.on(evt, push)
  setInterval(push, 400) // también caduca el instante que se queda quien acaba de callar
  push()
}
