// Recuperar tu cuenta con ayuda de amigos. Qué se reparte y cómo se protege: src/core/recovery.js. Lo normal es que no haya nada que hacer: la
// cuenta se reparte sola entre amigos conectados y los amigos guardan su parte solos (src/core/recoveryauto.js). Aquí se ve cómo va, se pueden
// apagar esas dos cosas, en «Avanzado» se eligen los amigos a mano y se pega el código de quien recupera; la ENTREGA de una parte la confirma
// un diálogo del sistema (src/main/recoverymain.js).
import { h, fill } from '../util.js'
import { state } from '../state.js'
import { layer, toast, confirmModal } from './overlays.js'
import { play } from '../sounds.js'

const clean = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const fail = (e) => toast(clean(e), 'warn', 9000)
const S = { owner: null, custody: { items: [], pending: [] }, auto: { enabled: true, state: 'idle', candidates: 0 } }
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
  } else if (ev.kind === 'ready') { if (!ev.replaced) toast('Tu cuenta ya se puede recuperar con ayuda de tus amigos (Ajustes → Mi cuenta).', 'ok', 9000) }
  else if (ev.kind === 'kept') toast(`Guardas, cifrada, una parte de la recuperación de ${ev.ownerName}. Por sí sola no da acceso a nada.`, 'info', 6000)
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
/** Cómo va la recuperación, en una frase (lo normal es que ya esté lista sin que nadie haya hecho nada). */
function statusLine() {
  const o = S.owner
  if (o) {
    const names = o.custodians.filter((c) => c.st === 'ok').map((c) => NAME(c.id))
    if (o.ready) return ['ok', `Protegida: ${o.n} amigos guardan una parte de tu cuenta (${names.join(', ')}). Si pierdes este equipo, con ${o.t} de ellos la recuperas.`]
    if (o.usable) return ['ok', `Casi lista: ${o.okN} de ${o.n} amigos ya guardan su parte, y con ${o.t} ya podrías recuperar. Falta que contesten los demás.`]
    return ['wait', `Preparándose: esperando a que ${o.n - o.okN === 1 ? 'un amigo guarde' : `${o.n - o.okN} amigos guarden`} su parte (se hace sola cuando se conecten).`]
  }
  if (!S.auto.enabled) return ['off', 'No tienes recuperación con amigos. Actívala aquí abajo o elige amigos a mano en «Avanzado».']
  if (S.auto.state === 'error') return ['wait', 'No se pudo preparar ahora mismo; se vuelve a intentar sola en un minuto.']
  return ['wait', 'Todavía no está preparada: hacen falta al menos 2 amigos conectados un rato en alguna de tus salas. Se hace sola en cuanto estén; no tienes que hacer nada.']
}

/** El cuadro de «Recuperación con amigos» para Ajustes: estado, los dos interruptores y, aparte, «Avanzado». */
export function recoveryBox() {
  const el = h('div', { dataset: { recoveryBox: '1' } })
  const sw = (key, label, help, after) => {
    const on = () => state.settings?.[key] !== false
    const btn = h('button.switch' + (on() ? '.on' : ''), { role: 'switch', 'aria-checked': String(on()), dataset: { recSwitch: key }, onclick: async () => {
      state.settings = await window.humble.setSettings({ [key]: !on() })
      btn.classList.toggle('on', on())
      btn.setAttribute('aria-checked', String(on()))
      if (after && on()) await window.humble.recoveryAuto().catch(() => {}) // al activarla, que la mire ya (no dentro de un minuto)
      refreshRecovery()
    } }, h('span.knob'))
    return h('div.sw-row', h('div', h('div.sw-label', label), h('div.muted', help)), btn)
  }
  const draw = () => {
    const mine = S.custody.items.length
    const [kind, text] = statusLine()
    fill(el,
      h('p.muted', 'Si pierdes este equipo y no tienes una copia de seguridad, tus amigos pueden ayudarte a recuperar tu cuenta. Pchat lo prepara solo: reparte una clave entre varios amigos que estén conectados y, si alguno falla o se va, la reparta de nuevo. Ninguno guarda nada útil por sí solo y no tienes que hacer nada.'),
      h('div.rec-status.' + kind, { dataset: { recStatus: kind } }, text),
      sw('recoveryAuto', 'Preparar mi recuperación automáticamente', 'Se reparte sola entre amigos conectados y se repara cuando alguno falla. Si la apagas, no se vuelve a preparar sola.', true),
      sw('recoveryKeep', 'Guardar sola la parte que me pidan mis amigos', 'Cifrada en tu equipo, y por sí sola no da acceso a nada. Si la apagas, te preguntaré cada vez.'),
      mine ? h('p.muted', { dataset: { recMine: String(mine) } }, `Guardas la parte de ${mine} ${mine === 1 ? 'persona' : 'personas'}. Cuando una te pida ayuda desde un equipo nuevo, te lo preguntaré antes de entregarla.`) : null,
      h('details.ports-adv', { dataset: { recAdv: '1' } },
        h('summary', 'Avanzado: elegir a mis amigos a mano'),
        h('p.muted', 'Elige tú quiénes guardan una parte y cuántos hacen falta. Lo que eliges a mano no se cambia solo (si un amigo falla, tendrás que cambiarlo tú).'),
        h('div.row', h('button.btn.secondary', { dataset: { recOpen: '1' }, onclick: openRecovery }, S.owner ? 'Ver y gestionar…' : 'Elegir amigos…'),
          S.owner && h('button.btn.link', { dataset: { recOff: '1' }, onclick: async () => {
            const ok = await confirmModal({ title: 'Dejar de usar la recuperación', body: h('p', 'Cada amigo borrará la parte que guarda (el que no esté conectado, en cuanto vuelva) y no se volverá a preparar sola. Tu cuenta no cambia.'), confirm: 'Dejar de usarla', danger: true })
            if (ok) { await window.humble.recoveryRevoke().catch(fail); state.settings = await window.humble.setSettings({}); refreshRecovery() }
          } }, 'Dejar de usar mi recuperación'))))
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
  let editing = false // «Cambiar de amigos»: se enseña la elección aunque ya haya un reparto (se sustituye al preparar el nuevo)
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
      h('h2', 'Elegir a mis amigos a mano'),
      h('p', 'Se prepara una copia de tu cuenta (tu identidad y las llaves de tus salas), cifrada con una clave que solo está en tu equipo. Cada amigo que elijas guarda esa copia cifrada y una parte de la clave. Si pierdes el equipo, abres Pchat en otro, eliges «Recuperar con ayuda de amigos» y, cuando algunos de ellos le dan su parte, tu cuenta vuelve.'),
      h('div.gov-note', 'Los amigos que guardan una parte, juntos (los que hagan falta), podrían abrir tu cuenta: elige a quienes no se vayan a confabular. Lo que elijas aquí a mano no se cambia solo.'),
      o && !editing ? ownerSection(o) : setupSection(others, defT),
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
    S.owner && h('p.muted', 'Al preparar el reparto nuevo, el que tienes ahora se retira.'),
    h('button.btn.brand', { dataset: { recGo: '1' }, disabled: pick.size < 2, onclick: async (e) => {
      e.currentTarget.disabled = true
      try {
        await window.humble.recoverySetup({ custodians: [...pick], t: need || defT, verified: state.verified })
        pick = new Set(); need = 0; editing = false
        toast('Petición enviada a tus amigos.', 'ok', 8000)
      } catch (err) { fail(err) }
      refreshRecovery()
    } }, 'Preparar la recuperación…'),
    S.owner && h('button.btn.link', { onclick: () => { editing = false; draw() } }, 'Volver'))
  const STATE = { wait: ['⏳', 'esperando a que acepte'], ok: ['✓', 'guarda su parte'], no: ['✗', 'ha rechazado guardarla'] }
  const ownerSection = (o) => h('div',
    h('h3', 'Tu recuperación'),
    h('p', o.ready ? `Lista: ${o.n} amigos guardan una parte y bastan ${o.t} para recuperar.` : 'Esperando a tus amigos. Cuando todos hayan aceptado, quedará lista.'),
    h('div.ports-list', ...o.custodians.map((c) => h('div.ports-card', { dataset: { recCustodian: c.id } },
      h('div.ports-main', h('div.ports-title', h('b', `${STATE[c.st][0]} ${NAME(c.id)}`)), h('div.muted', STATE[c.st][1] + (c.st === 'ok' ? (c.upToDate ? ' · copia al día' : ' · poniéndose al día…') : '')))))),
    o.custodians.some((c) => c.st === 'no') && h('div.gov-why', 'Alguien ha rechazado: la recuperación no está completa. Puedes preparar otra con otros amigos.'),
    h('div.row', h('button.btn.secondary', { dataset: { recRedo: '1' }, onclick: () => { editing = true; pick = new Set(); need = 0; draw() } }, 'Cambiar de amigos')))
  const custodySection = () => {
    const items = S.custody.items
    return h('div',
      h('h3', 'Partes de otras personas que guardas'),
      items.length ? h('div.ports-list', ...items.map((it) => h('div.ports-card', { dataset: { recItem: it.set } },
        h('div.ports-main', h('div.ports-title', h('b', it.ownerName)), h('div.muted', `Hacen falta ${it.t} de ${it.n} amigos para recuperar su cuenta.`)),
        h('div.row.tight',
          h('button.btn.secondary.small', { dataset: { recHelp: it.set }, onclick: () => openHelp([it]) }, 'Ayudar a recuperar…'),
          h('button.btn.link.small', { onclick: async () => { const ok = await confirmModal({ title: 'Dejar de guardar', body: h('p', `Borrarás la parte de ${it.ownerName}. Si luego la necesita, tendrá que contar con otros amigos.`), confirm: 'Borrarla', danger: true }); if (ok) { await window.humble.recoveryForget(it.owner, it.set).catch(fail); refreshRecovery() } } }, 'Dejar de guardar')))))
        : h('p.muted', 'Nadie te ha pedido guardar una parte todavía.'))
  }
  render = draw
  draw()
  poll = setInterval(() => { if (document.body.contains(el)) refreshRecovery(); else clearInterval(poll) }, 1500)
  refreshRecovery()
}

/** Entradas de menú para quien guarda partes de otros: ayudar a recuperar una cuenta sin tener que buscarlo en Ajustes. */
export function recoveryMenuItems() {
  return S.custody.items.length ? [{ label: 'Ayudar a un amigo a recuperar su cuenta', icon: 'check', onclick: () => openHelp() }] : []
}

/**
 * Ayudar a recuperar: se pega el código que enseña el equipo nuevo y, completo, se envía solo (sin pulsar nada más). El permiso para entregar
 * la parte lo da el diálogo del sistema, que cancela por defecto. Con la parte de una sola persona no hay que elegir a quién.
 */
export function openHelp(items = S.custody.items) {
  if (!items.length) { toast('Nadie te ha pedido guardar su recuperación todavía.', 'info'); return }
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  let chosen = items.length === 1 ? items[0] : null
  let busy = false
  const who = h('div')
  const code = h('input.text', { placeholder: 'Pega aquí el código que enseña el equipo nuevo', spellcheck: false, autocomplete: 'off', maxLength: 200, dataset: { recCode: '1' } })
  const error = h('div.setup-error')
  const go = h('button.btn.brand', { dataset: { recSend: '1' }, onclick: () => send() }, 'Continuar')
  const complete = () => code.value.replace(/[^A-Za-z0-9]/g, '').length >= 58
  async function send() {
    if (busy || !chosen) return
    busy = true
    error.textContent = ''
    go.disabled = true
    go.textContent = 'Esperando tu confirmación…'
    try {
      const r = await window.humble.recoveryHelp(chosen.owner, chosen.set, code.value)
      toast(r.done ? `Listo: ${chosen.ownerName} ya tiene lo necesario para recuperar su cuenta.` : `Parte entregada a ${chosen.ownerName}. Hacen falta ${chosen.t} amigos en total.`, 'ok', 9000)
      close()
    } catch (e) { error.textContent = clean(e) }
    busy = false
    go.disabled = false
    go.textContent = 'Continuar'
    refreshRecovery()
  }
  code.addEventListener('input', () => { if (complete()) send() }) // al pegar el código entero se sigue solo: lo único que queda es el aviso del sistema
  const drawWho = () => fill(who,
    chosen
      ? h('p', `${chosen.ownerName} está abriendo Pchat en un equipo nuevo y te habrá dado un código (de 58 letras y cifras). Pégalo aquí: se envía solo.`)
      : h('div', h('p', '¿A quién ayudas?'), h('div.chips', ...items.map((it) => h('button.chip', { type: 'button', dataset: { recWho: it.set }, onclick: () => { chosen = it; drawWho(); code.focus() } }, it.ownerName)))))
  drawWho()
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', 'Ayudar a recuperar una cuenta'),
      who,
      h('p.muted', 'Hazlo solo si esa persona te lo ha pedido a ti (te ha llamado o escrito diciendo que ha cambiado de equipo). Antes de entregar nada, el sistema te lo preguntará y podrás cancelar.'),
      code, error),
    h('div.modal-foot', h('button.btn.link', { onclick: close }, 'Cancelar'), go)))
  code.focus()
}
