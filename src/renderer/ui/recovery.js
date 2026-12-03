// Recuperar tu cuenta con ayuda de amigos. Qué se reparte y cómo se protege: src/core/recovery.js. Aquí solo se elige a los amigos, se ve el
// estado y se pega el código de quien recupera; la ENTREGA de una parte la confirma un diálogo del sistema (src/main/recoverymain.js).
import { h, fill } from '../util.js'
import { state } from '../state.js'
import { layer, toast, confirmModal } from './overlays.js'
import { play } from '../sounds.js'

const clean = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const fail = (e) => toast(clean(e), 'warn', 9000)
const S = { owner: null, custody: { items: [], pending: [] } }
let box = null
let refreshTimer = null
let render = null
const cards = new Map()

export async function refreshRecovery() {
  try { Object.assign(S, await window.humble.recoveryState()) } catch { return }
  paintCards()
  render?.()
}
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshRecovery, 150) }

export function mountRecovery() {
  box = h('div#recoveries')
  document.body.append(box)
  refreshRecovery().then(() => window.humble.recoveryRefresh(state.verified).catch(() => {})) // las marcas «verificado» solo viven aquí: se pasan para que la copia las lleve
}

/** Novedades del núcleo: alguien te pide guardar una parte, una parte se entregó, etc. */
export function onRecovery(ev) {
  if (!ev || typeof ev !== 'object') return
  if (ev.kind === 'offer') {
    if (state.notify.sounds) play('message')
    if (!document.hasFocus() && state.notify.desktop) window.humble.notify({ title: 'Recuperación de cuenta', body: `${ev.ownerName} te pide que guardes una parte de su recuperación`, ch: state.view.ch }).catch(() => {})
  } else if (ev.kind === 'ready') toast('Tu recuperación con amigos está lista: todos guardan su parte.', 'ok', 9000)
  else if (ev.kind === 'helped') toast(ev.done ? `Has ayudado a ${ev.ownerName}: ya tiene lo necesario para recuperar su cuenta.` : `Has entregado tu parte a ${ev.ownerName}.`, 'ok', 9000)
  else if (ev.kind === 'removed') toast(`${ev.ownerName || 'Alguien'} ha retirado la parte que guardabas.`, 'info', 7000)
  refreshSoon()
}

// ───────────── Peticiones de guardar (tarjetas) ─────────────
function paintCards() {
  if (!box) return
  const keys = new Set(S.custody.pending.map((p) => `${p.owner}:${p.set}`))
  for (const [k, el] of [...cards]) if (!keys.has(k)) { el.remove(); cards.delete(k) }
  for (const p of S.custody.pending) {
    const k = `${p.owner}:${p.set}`
    if (cards.has(k)) continue
    const el = h('div.xfer', { dataset: { recOffer: k } },
      h('div.x-title', h('b', `${p.ownerName} quiere que guardes una parte de su cuenta`)),
      h('div.muted', `Es para que ${p.ownerName} pueda recuperar su cuenta si pierde su equipo: se necesitan ${p.t} de ${p.n} amigos y tu parte, por sí sola, no da acceso a nada. Se guarda cifrada en tu equipo. Cuando ${p.ownerName} la pida de nuevo, antes de entregarla te preguntaremos y tendrás que comprobar que de verdad es esa persona.`),
      h('div.x-actions',
        h('button.btn.green.small', { dataset: { recAccept: k }, onclick: async () => { await window.humble.recoveryAccept(p.owner, p.set).catch(fail); refreshRecovery() } }, 'Aceptar y guardar'),
        h('button.btn.secondary.small', { dataset: { recDecline: k }, onclick: async () => { await window.humble.recoveryDecline(p.owner, p.set).catch(fail); refreshRecovery() } }, 'Rechazar')))
    cards.set(k, el)
    box.append(el)
  }
}

// ───────────── Ajustes → Mi cuenta ─────────────
/** El cuadro de «Recuperación con amigos» para Ajustes. */
export function recoveryBox() {
  const el = h('div', { dataset: { recoveryBox: '1' } })
  const draw = () => {
    const o = S.owner
    const mine = S.custody.items.length
    fill(el,
      h('p.muted', 'Si pierdes este equipo y no tienes una copia de seguridad, tus amigos pueden ayudarte a recuperar tu cuenta: repartes una clave entre 2 a 7 de ellos y bastan algunos para devolvértela, aunque no estén conectados a la vez. Ninguno guarda nada útil por sí solo.'),
      o ? h('p', o.ready ? `Activa: ${o.n} amigos guardan una parte y hacen falta ${o.t}.` : 'Preparada, esperando a que todos acepten.') : h('p.muted', 'No tienes recuperación con amigos.'),
      h('div.row', h('button.btn.secondary', { dataset: { recOpen: '1' }, onclick: openRecovery }, o ? 'Ver y gestionar…' : 'Configurar…'),
        h('span.muted', mine ? `Guardas la parte de ${mine} ${mine === 1 ? 'persona' : 'personas'}.` : '')))
  }
  render = (draw(), draw)
  refreshRecovery()
  return el
}

const NAME = (id) => state.byId.get(id)?.name || 'Amigo ' + id.slice(0, 4)

export function openRecovery() {
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) shut() })
  const body = h('div.modal-body')
  let pick = new Set()
  let need = 0
  let poll = null
  const prev = render
  const shut = () => { clearInterval(poll); render = prev; close() }
  el.addEventListener('dismiss', () => { clearInterval(poll); render = prev })
  el.append(h('div.modal.wide.recovery', { dataset: { recoveryModal: '1' } }, body, h('div.modal-foot', h('button.btn.brand', { onclick: shut }, 'Cerrar'))))
  const draw = () => {
    const typing = document.activeElement && body.contains(document.activeElement) && document.activeElement.tagName === 'INPUT'
    if (typing) return
    const o = S.owner
    const others = state.members.filter((m) => m.id !== state.me.id) // también los que ahora no están conectados: reciben la petición cuando se conecten
    const defT = Math.max(2, Math.min(pick.size - 1, Math.ceil((pick.size + 1) / 2)))
    if (!need || need > pick.size || need < 2) need = defT
    fill(body,
      h('h2', 'Recuperación con amigos'),
      h('p', 'Se prepara una copia de tu cuenta (tu identidad y las llaves de tus salas), cifrada con una clave que solo está en tu equipo. Cada amigo que elijas guarda esa copia cifrada y una parte de la clave. Si pierdes el equipo, abres Pchat en otro, eliges «Recuperar con ayuda de amigos» y, cuando algunos de ellos le dan su parte, tu cuenta vuelve.'),
      h('div.gov-note', 'Lo que hay que saber: los amigos que guardan una parte, juntos (los que hagan falta), pueden abrir tu cuenta. Elige a quienes no se confabulen y recuerda que, si alguien convence a suficientes de ellos de que es otra persona, se quedaría con tu cuenta; por eso cada amigo tiene que comprobar por otro medio (una llamada) que eres tú antes de ayudar, y la sala se entera cuando alguien lo hace.'),
      o ? ownerSection(o) : setupSection(others, defT),
      custodySection())
  }
  const setupSection = (online, defT) => h('div',
    h('h3', 'Elige a tus amigos'),
    online.length < 2 ? h('p.muted', 'Hacen falta al menos 2 amigos en la sala para preparar la recuperación.')
      : h('div.chips', ...online.map((m) => h('button.chip' + (pick.has(m.id) ? '.on' : ''), { type: 'button', dataset: { recFriend: m.id }, onclick: () => { pick.has(m.id) ? pick.delete(m.id) : pick.add(m.id); if (pick.size > 7) { pick.delete(m.id); toast('Como máximo 7 amigos.', 'warn') } need = 0; draw() } }, m.name, !m.online && h('span.muted', ' (sin conexión)')))),
    pick.size >= 2 && h('p.muted', 'Los que no estén conectados ahora recibirán la petición en cuanto se conecten.'),
    pick.size >= 2 && h('div.field', h('div.label', `Cuántos hacen falta para recuperar (de ${pick.size})`),
      h('div.stepper',
        h('button.btn.secondary.small', { onclick: () => { need = Math.max(2, (need || defT) - 1); draw() } }, '−'), h('span.stepper-n', String(need || defT)),
        h('button.btn.secondary.small', { onclick: () => { need = Math.min(pick.size, (need || defT) + 1); draw() } }, '+')),
      (need || defT) >= pick.size && h('div.gov-why', { dataset: { recAll: '1' } }, 'Con este número hacen falta TODOS: si alguno no puede ayudar cuando lo necesites, no podrás recuperar. Si puedes, elige a más amigos o baja el número.'),
      h('p.muted', 'Con pocos es más fácil recuperar y también más fácil que alguien te la quite; con muchos es más seguro pero necesitas más ayuda. Mejor que haga falta uno menos que el total: así, si un amigo no está, puedes recuperar igual. Nunca puede bastar uno solo.')),
    h('button.btn.brand', { dataset: { recGo: '1' }, disabled: pick.size < 2, onclick: async (e) => {
      e.currentTarget.disabled = true
      try {
        await window.humble.recoverySetup({ custodians: [...pick], t: need || defT, verified: state.verified })
        pick = new Set(); need = 0
        toast('Petición enviada. Cada amigo tiene que aceptar guardar su parte.', 'ok', 8000)
      } catch (err) { fail(err) }
      refreshRecovery()
    } }, 'Preparar la recuperación…'))
  const STATE = { wait: ['⏳', 'esperando a que acepte'], ok: ['✓', 'guarda su parte'], no: ['✗', 'ha rechazado guardarla'] }
  const ownerSection = (o) => h('div',
    h('h3', 'Tu recuperación'),
    h('p', o.ready ? `Lista: ${o.n} amigos guardan una parte y bastan ${o.t} para recuperar.` : 'Esperando a tus amigos. Cuando todos hayan aceptado, quedará lista.'),
    h('div.ports-list', ...o.custodians.map((c) => h('div.ports-card', { dataset: { recCustodian: c.id } },
      h('div.ports-main', h('div.ports-title', h('b', `${STATE[c.st][0]} ${NAME(c.id)}`)), h('div.muted', STATE[c.st][1] + (c.st === 'ok' ? (c.upToDate ? ' · copia al día' : ' · poniéndose al día…') : '')))))),
    o.custodians.some((c) => c.st === 'no') && h('div.gov-why', 'Alguien ha rechazado: la recuperación no está completa. Puedes preparar otra con otros amigos.'),
    h('div.row', h('button.btn.secondary', { dataset: { recRedo: '1' }, onclick: async () => { const ok = await confirmModal({ title: 'Cambiar de amigos', body: h('p', 'Se retirará el reparto actual (cada amigo borra su parte) y podrás preparar uno nuevo.'), confirm: 'Retirar y volver a elegir' }); if (ok) { await window.humble.recoveryRevoke().catch(fail); refreshRecovery() } } }, 'Cambiar de amigos'),
      h('button.btn.link', { dataset: { recOff: '1' }, onclick: async () => { const ok = await confirmModal({ title: 'Dejar de usar la recuperación', body: h('p', 'Cada amigo borrará la parte que guarda (el que no esté conectado, en cuanto vuelva). Tu cuenta no cambia.'), confirm: 'Dejar de usarla', danger: true }); if (ok) { await window.humble.recoveryRevoke().catch(fail); refreshRecovery() } } }, 'Dejar de usar la recuperación')))
  const custodySection = () => {
    const items = S.custody.items
    return h('div',
      h('h3', 'Partes de otras personas que guardas'),
      items.length ? h('div.ports-list', ...items.map((it) => h('div.ports-card', { dataset: { recItem: it.set } },
        h('div.ports-main', h('div.ports-title', h('b', it.ownerName)), h('div.muted', `Hacen falta ${it.t} de ${it.n} amigos para recuperar su cuenta.`)),
        h('div.row.tight',
          h('button.btn.secondary.small', { dataset: { recHelp: it.set }, onclick: () => openHelp(it) }, 'Ayudar a recuperar…'),
          h('button.btn.link.small', { onclick: async () => { const ok = await confirmModal({ title: 'Dejar de guardar', body: h('p', `Borrarás la parte de ${it.ownerName}. Si luego la necesita, tendrá que contar con otros amigos.`), confirm: 'Borrarla', danger: true }); if (ok) { await window.humble.recoveryForget(it.owner, it.set).catch(fail); refreshRecovery() } } }, 'Dejar de guardar')))))
        : h('p.muted', 'Nadie te ha pedido guardar una parte todavía.'))
  }
  render = draw
  draw()
  poll = setInterval(() => { if (document.body.contains(el)) refreshRecovery(); else clearInterval(poll) }, 1500)
  refreshRecovery()
}

/** Ayudar a recuperar: se pega el código que enseña el equipo nuevo. El permiso para entregar lo da el diálogo del sistema. */
function openHelp(it) {
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  const code = h('input.text', { placeholder: 'Pega aquí el código que enseña el equipo nuevo', spellcheck: false, autocomplete: 'off', maxLength: 200, dataset: { recCode: '1' } })
  const error = h('div.setup-error')
  const go = h('button.btn.brand', { dataset: { recSend: '1' }, onclick: async () => {
    error.textContent = ''
    go.disabled = true
    go.textContent = 'Esperando tu confirmación…'
    try {
      const r = await window.humble.recoveryHelp(it.owner, it.set, code.value)
      toast(r.done ? `Listo: ${it.ownerName} ya tiene lo necesario para recuperar su cuenta.` : `Parte entregada a ${it.ownerName}. Hacen falta ${it.t} amigos en total.`, 'ok', 9000)
      close()
    } catch (e) { error.textContent = clean(e) }
    go.disabled = false
    go.textContent = 'Continuar…'
    refreshRecovery()
  } }, 'Continuar…')
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', `Ayudar a ${it.ownerName} a recuperar su cuenta`),
      h('p', `${it.ownerName} está abriendo Pchat en un equipo nuevo y te habrá dado un código (de 58 letras y cifras). Pégalo aquí.`),
      h('div.gov-note.bad', `Antes de seguir, asegúrate de que de verdad es ${it.ownerName}: llámale o habla con esa persona en persona. Quien se hiciera pasar por ella y convenciera a suficientes amigos se quedaría con su cuenta. En el siguiente paso el sistema te lo volverá a preguntar.`),
      code, error),
    h('div.modal-foot', h('button.btn.link', { onclick: close }, 'Cancelar'), go)))
  code.focus()
}
