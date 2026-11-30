// Verificar la identidad de alguien con el código de seguridad (calculado en core/safety.js). La marca «verificado» es solo tuya.
import { h } from '../util.js'
import { state, bus, member } from '../state.js'
import { store } from '../util.js'
import { layer, toast } from './overlays.js'

state.verified = store('verified') || {} // { id: cuándo lo verificaste }

export const isVerified = (id) => !!state.verified[id]

function setVerified(id, on) {
  const next = { ...state.verified }
  if (on) next[id] = Date.now()
  else delete next[id]
  state.verified = next
  store('verified', next)
  bus.emit('members')
}

/** ¿Hay otro miembro con el mismo nombre? (alguien con el código de sala puede entrar con un nombre ya usado) */
export const sameNameAs = (id) => {
  const n = member(id).name.trim().toLowerCase()
  return state.members.filter((m) => m.id !== id && m.name.trim().toLowerCase() === n)
}

export async function openVerify(id) {
  const m = member(id)
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  let code = '…'
  try { code = await window.humble.identityCode(id) } catch (e) { toast('No se pudo calcular el código.', 'warn'); close(); return }
  const done = (on) => { setVerified(id, on); toast(on ? `${m.name} queda como verificado` : 'Verificación quitada', on ? 'ok' : 'info'); close() }
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', 'Verificar a ' + m.name),
      h('p', 'Este código lo calculan los dos equipos a partir de las identidades de ambos. Compáralo con el que ve ' + m.name + ' por otro medio (en persona, por teléfono, por otro chat). Si es idéntico, esa clave es suya: nadie se está haciendo pasar por esa persona.'),
      h('div.safety-code', code),
      h('p.muted', 'Si no coincide, no es la persona que crees. La verificación es solo tuya: no la ve nadie más.')),
    h('div.modal-foot',
      h('button.btn.link', { onclick: close }, 'Cerrar'),
      isVerified(id) && h('button.btn.secondary', { onclick: () => done(false) }, 'Quitar verificación'),
      !isVerified(id) && h('button.btn.brand', { onclick: () => done(true) }, 'Coincide: marcar como verificado'))))
}
