// Lista de miembros (derecha): en línea / sin conexión.
import { h, avatar, fill } from '../util.js'
import { openProfile } from './popout.js'
import { isVerified } from './verify.js'
import { icon } from '../icons.js'
import { state, bus } from '../state.js'
import { govButton, memberTag } from './gov.js'

let root

export function mountMembers(el) {
  root = el
  bus.on('members', render)
  bus.on('gov', render)
  bus.on('toggleMembers', render)
  render()
}

function row(m) {
  return h('div.member' + (m.online ? '' : '.offline'), { onclick: (e) => openProfile(e.currentTarget, m.id) },
    h('div.m-avatar', avatar(m, 32), h('span.status-dot' + (m.online ? '.online' : '.off'))),
    h('span.m-name', m.name + (m.id === state.me.id ? ' (tú)' : '')),
    m.id !== state.me.id && isVerified(m.id) && h('span.verified', { tip: 'Verificado por ti' }, icon('check', 14)),
    memberTag(m))
}

function render() {
  root.classList.toggle('hidden', !state.showMembers)
  const sorted = [...state.members].sort((a, b) => a.name.localeCompare(b.name, 'es'))
  const on = sorted.filter((m) => m.online)
  const off = sorted.filter((m) => !m.online)
  fill(root,
    govButton(),
    h('div.m-cat', `En línea — ${on.length}`), ...on.map(row),
    off.length > 0 && h('div.m-cat', `Sin conexión — ${off.length}`),
    ...off.map(row))
}
