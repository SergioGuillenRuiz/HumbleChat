// Página de la ventana de confirmación (src/main/consentwin.js). Solo PINTA lo que le manda el proceso principal (siempre con textContent) y
// contesta sí o no por el puente mínimo. Los iconos son SVG fijos: nada de lo que llega se interpreta como HTML.
const $ = (id) => document.getElementById(id)
const ICON = {
  share: '<svg viewBox="0 0 24 24"><path d="M21.58 16.09l-1.09-7.66A3.996 3.996 0 0 0 16.53 5H7.47C5.48 5 3.79 6.46 3.51 8.43l-1.09 7.66A2.995 2.995 0 0 0 5.4 19.5c.8 0 1.56-.32 2.12-.88L9.14 17h5.72l1.62 1.62c.56.56 1.32.88 2.12.88 1.82 0 3.17-1.6 2.98-3.41ZM11 11H9v2H8v-2H6v-1h2V8h1v2h2v1Zm4 1.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm2-2a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>',
  key: '<svg viewBox="0 0 24 24"><path d="M12.65 10A5.99 5.99 0 0 0 7 6c-3.31 0-6 2.69-6 6s2.69 6 6 6a5.99 5.99 0 0 0 5.65-4H17v4h4v-4h2v-4H12.65ZM7 14c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2Z"/></svg>',
  server: '<svg viewBox="0 0 24 24"><path d="M4 4h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm0 9h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm2.5-6.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm0 9a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 2 1 21h22L12 2Zm1 15h-2v-2h2v2Zm0-4h-2V9h2v4Z"/></svg>'
}
const MARK = { ok: '✓', info: 'i', warn: '!' }

function render(s) {
  document.title = s.title
  const danger = s.danger || !!s.warning
  const badge = $('badge')
  badge.className = 'badge' + (s.icon === 'warn' ? ' warn' : danger ? ' danger' : '')
  badge.innerHTML = ICON[s.icon] || ICON.share // SVG fijo del diccionario de arriba: nunca texto recibido
  $('q').textContent = s.question
  $('chip').textContent = s.chip
  $('lead').textContent = s.lead
  const pts = $('points')
  pts.replaceChildren(...s.points.map((p) => {
    const li = document.createElement('li'); li.className = p.k
    const dot = document.createElement('span'); dot.className = 'dot'; dot.textContent = MARK[p.k] || 'i'
    const t = document.createElement('span'); t.textContent = p.t
    li.append(dot, t)
    return li
  }))
  $('warning').textContent = s.warning
  const check = $('check')
  check.hidden = !s.checkbox
  $('checktext').textContent = s.checkbox
  const more = $('more')
  more.hidden = !s.details.length
  $('details').replaceChildren(...s.details.map((t) => { const li = document.createElement('li'); li.textContent = t; return li }))
  const ok = $('ok'); const cancel = $('cancel')
  ok.textContent = s.confirm
  cancel.textContent = s.cancel
  ok.className = danger ? 'danger' : ''
  const sync = () => { ok.disabled = !!s.checkbox && !check.checked }
  check.addEventListener('change', sync)
  sync()
  ok.addEventListener('click', () => { if (!ok.disabled) window.consent.answer(true, check.checked) })
  cancel.addEventListener('click', () => window.consent.answer(false, false))
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); window.consent.answer(false, false) } })
  more.addEventListener('toggle', () => requestAnimationFrame(measure))
  cancel.focus() // el foco y la tecla Intro empiezan en «cancelar»: aceptar exige un gesto deliberado
  requestAnimationFrame(measure)
}

function measure() { window.consent.size(Math.ceil($('card').getBoundingClientRect().height)) }

window.consent.onSpec(render)
