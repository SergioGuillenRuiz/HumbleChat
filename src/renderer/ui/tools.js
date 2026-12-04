// Utilidades de la llamada: ruleta, equipos, cara o cruz, dado y orden aleatorio.
// Todo se ve EN la sala (en el escenario de la llamada, como la pizarra), nunca en una ventana flotante.
// Quien pulsa calcula el resultado una vez (toolslogic.js) y se lo manda a los demás de la llamada: todos ven lo mismo, con la misma animación.
import { h, store } from '../util.js'
import { play } from '../sounds.js'
import { state, bus } from '../state.js'
import { utilBus, sendToCall } from '../voice.js'
import { toast, openContextMenu } from './overlays.js'
import { icon } from '../icons.js'
import * as T from '../toolslogic.js'
import { openBoard, onBoardMessage, onBoardLink, mountBoard } from './board.js'

const PALETTE = ['#5865f2', '#3ba55d', '#faa61a', '#eb459e', '#ed4245', '#1abc9c', '#9b59b6', '#e67e22']
// Lo que hay a la vista en el escenario: un formulario (solo mío) o un resultado (lo ven todos). Se crea una vez y se reutiliza en cada redibujado de la vista.
let cur = null // { el, cancel }
export const utilShown = () => !!cur && !!state.voice
/** El escenario de las utilidades para la vista de la llamada: el panel y, debajo, la gente de la llamada. */
export const utilStage = (strip) => h('div.stage.util-stage', { dataset: { kind: 'util' } }, h('div.util-wrap', cur.el), strip)
function closeUtil() { if (!cur) return; cur.cancel?.(); cur = null; bus.emit('voice') }
function present(el, cancel) { cur?.cancel?.(); cur = { el, cancel }; bus.emit('voice') }
const panel = (cls, title, ico, by, body, foot, attrs = {}) => h('div.util-panel' + cls, attrs,
  h('div.util-head', icon(ico, 22), h('div', h('div.util-title', title), by && h('div.util-by', by)),
    h('button.icon-btn', { type: 'button', tip: 'Cerrar', dataset: { util: 'close' }, onclick: closeUtil }, icon('close', 20))),
  h('div.util-body', body), foot && h('div.util-foot', foot))
const ICON = { wheel: 'wheel', teams: 'people', order: 'shuffle', coin: 'coin', dice: 'dice', timer: 'timer' }

const nameOf = (id) => state.byId.get(id)?.name || 'Alguien'

export function mountTools() {
  utilBus.handler = (fromId, m) => { if (onBoardMessage(fromId, m)) return; const r = T.validateResult(m); if (r) showResult(r, nameOf(fromId)) }
  utilBus.onLink = onBoardLink // quien entra tarde recibe lo que ya hay en la pizarra
  bus.on('voice', () => { if (!state.voice && cur) { cur.cancel?.(); cur = null } }) // al salir de la llamada se olvida
  mountBoard()
}

/** Los de este canal de voz que están en línea y dentro de la llamada. */
const participants = (ch) => state.members.filter((m) => m.online && m.voice?.ch === ch).map((m) => m.name)

/** Desplegable con las utilidades, para el canal de voz `ch`. */
export function openToolsMenu(anchor, ch) {
  const r = anchor.getBoundingClientRect()
  const x = Math.min(r.left, window.innerWidth - 240)
  openContextMenu(x, Math.max(8, r.top - 6 - 7 * 36), [
    { label: 'Ruleta', icon: 'wheel', onclick: () => openChooser({ ch, kind: 'wheel' }) },
    { label: 'Equipos aleatorios', icon: 'people', onclick: () => openChooser({ ch, kind: 'teams' }) },
    { label: 'Cara o cruz', icon: 'coin', onclick: () => run(T.flipCoin()) },
    { label: 'Dado', icon: 'dice', onclick: () => openDice() },
    { label: 'Orden aleatorio', icon: 'shuffle', onclick: () => openChooser({ ch, kind: 'order' }) },
    { label: 'Temporizador', icon: 'timer', onclick: () => openTimer() },
    { label: 'Pizarra', icon: 'pencil', onclick: () => { closeUtil(); openBoard() } }
  ])
}

/** Lanza un resultado: se lo enseña a los de la llamada y se lo enseña a uno mismo. */
function run(result) {
  sendToCall({ k: 'util', d: result })
  showResult(result, state.me.name, true)
}

const TITLES = { wheel: 'Ruleta', teams: 'Equipos aleatorios', order: 'Orden aleatorio' }
const HELP = {
  wheel: 'Cada persona de la llamada tiene su porción. Quita a quien no participe o añade opciones.',
  teams: 'Se reparten al azar, lo más parejo posible. Quita a quien no juegue.',
  order: 'Se ordena al azar a todos los marcados (por ejemplo, para saber quién empieza).'
}

/** Elegir quién entra (los de la llamada, más opciones propias) y cuántos equipos si hace falta. */
function openChooser({ ch, kind }) {
  if (!state.voice) { toast('Las utilidades son para los de una llamada: únete a una.', 'warn'); return }
  const items = participants(ch).map((name) => ({ name, on: true, mine: false }))
  let teams = 2
  const chips = h('div.chips')
  const extra = h('input.text', { placeholder: 'Añadir una opción y pulsar Intro', maxLength: 40, spellcheck: false })
  const count = h('span.stepper-n', '2')
  const hint = h('p.muted.util-hint')
  const sel = () => items.filter((i) => i.on).map((i) => i.name)
  function draw() {
    chips.replaceChildren(...items.map((it, i) => h('button.chip' + (it.on ? '.on' : ''), {
      type: 'button', onclick: () => { it.on = !it.on; draw() },
      oncontextmenu: (e) => { if (it.mine) { e.preventDefault(); items.splice(i, 1); draw() } }
    }, it.name, it.mine && h('span.chip-x', { tip: 'Quitar', onclick: (e) => { e.stopPropagation(); items.splice(i, 1); draw() } }, '×'))))
    const n = sel().length
    hint.textContent = n === 0 ? 'No hay nadie en esta llamada. Añade opciones a mano.' : `${n} ${n === 1 ? 'seleccionada' : 'seleccionadas'}.`
  }
  extra.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !extra.value.trim()) return
    const [name] = T.cleanNames([extra.value])
    if (name && items.length < T.LIMITS.names) items.push({ name, on: true, mine: true })
    extra.value = ''
    draw()
  })
  const go = () => {
    try {
      const names = sel()
      run(kind === 'wheel' ? T.spinWheel(names) : kind === 'teams' ? T.makeTeams(names, teams) : T.randomOrder(names))
    } catch (e) { toast(e.message, 'warn') }
  }
  const stepper = kind === 'teams' && h('div.field', h('div.label', 'Número de equipos'),
    h('div.stepper',
      h('button.btn.secondary.small', { type: 'button', onclick: () => { teams = Math.max(2, teams - 1); count.textContent = String(teams) } }, '−'), count,
      h('button.btn.secondary.small', { type: 'button', onclick: () => { teams = Math.min(T.LIMITS.teams, teams + 1); count.textContent = String(teams) } }, '+')))
  present(panel('.util-form', TITLES[kind], ICON[kind], null,
    [h('p.muted', HELP[kind]), chips, hint, h('label.field', 'Añadir opción', extra), stepper],
    [h('button.btn.secondary', { type: 'button', onclick: closeUtil }, 'Cancelar'),
      h('button.btn.brand', { onclick: go, dataset: { go: kind } }, kind === 'wheel' ? 'Girar' : kind === 'teams' ? 'Crear equipos' : 'Ordenar')]))
  draw()
  extra.focus()
}

function openDice() {
  if (!state.voice) { toast('Las utilidades son para los de una llamada: únete a una.', 'warn'); return }
  const sides = h('select', ...[4, 6, 8, 10, 12, 20, 100].map((n) => h('option', { value: n, selected: n === 6 }, 'd' + n)))
  const n = h('select', ...[1, 2, 3, 4, 5, 6].map((c) => h('option', { value: c }, String(c))))
  present(panel('.util-form', 'Dado', ICON.dice, null,
    [h('label.field', 'Caras', sides), h('label.field', 'Cuántos dados', n)],
    [h('button.btn.secondary', { type: 'button', onclick: closeUtil }, 'Cancelar'),
      h('button.btn.brand', { dataset: { go: 'dice' }, onclick: () => run(T.rollDice(Number(sides.value), Number(n.value))) }, 'Tirar')]))
}

/** Temporizador: duración y nombre opcional; lo ven y lo cuentan todos los de la llamada. */
function openTimer() {
  if (!state.voice) { toast('Las utilidades son para los de una llamada: únete a una.', 'warn'); return }
  let mins = 5
  const custom = h('input.text', { type: 'number', min: 1, max: 180, step: 1, placeholder: 'Otro (min)', dataset: { timerCustom: '' } })
  const label = h('input.text', { placeholder: 'Para qué es (opcional): descanso, turno…', maxLength: 40, spellcheck: false })
  const chips = h('div.chips')
  const draw = () => chips.replaceChildren(...[1, 5, 10, 15, 30].map((n) => h('button.chip' + (n === mins && !custom.value ? '.on' : ''), {
    type: 'button', dataset: { mins: n }, onclick: () => { mins = n; custom.value = ''; draw() }
  }, n + ' min')))
  custom.addEventListener('input', draw)
  const go = () => {
    try { run(T.startTimer(Math.round((custom.value ? Number(custom.value) : mins) * 60000), label.value)) } catch (e) { toast(e.message, 'warn') }
  }
  present(panel('.util-form', 'Temporizador', ICON.timer, null,
    [h('p.muted', 'Empieza para todos a la vez. Cualquiera de la llamada puede pararlo.'), chips, h('label.field', 'Duración personalizada', custom), h('label.field', 'Nombre', label)],
    [h('button.btn.secondary', { type: 'button', onclick: closeUtil }, 'Cancelar'),
      h('button.btn.brand', { onclick: go, dataset: { go: 'timer' } }, 'Empezar')]))
  draw()
}

/** Cuenta atrás en el panel. `timerScale` (hc.dbg) solo existe para probarla en segundos. */
function timerOut(r, out, done) {
  const scale = Number(store('dbg')?.timerScale) > 0 ? Number(store('dbg').timerScale) : 1
  const total = r.ms * scale
  const t0 = performance.now()
  const clock = h('div.timer-clock', T.fmtClock(r.ms))
  const bar = h('div.timer-bar-i')
  out.append(r.label && h('div.timer-label', r.label), clock, h('div.timer-bar', bar))
  let id = 0
  const tick = () => {
    const left = Math.max(0, total - (performance.now() - t0))
    clock.textContent = T.fmtClock(left / scale)
    bar.style.width = (100 * (1 - left / total)).toFixed(1) + '%'
    if (left > 0) return
    clearInterval(id)
    out.closest('.util-panel')?.classList.add('timer-end')
    clock.textContent = '¡Tiempo!'
    play('timer')
    done('fin')
  }
  id = setInterval(tick, 250)
  tick()
  return () => clearInterval(id)
}

// ───────────── Resultado (lo ven todos) ───────────── ─────────────
const RESULT_TITLE = { wheel: 'Ruleta', teams: 'Equipos aleatorios', coin: 'Cara o cruz', dice: 'Dado', order: 'Orden aleatorio', timer: 'Temporizador' }
const SVG = 'http://www.w3.org/2000/svg'

function wheelSvg(items) {
  const n = items.length
  const R = 140
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '-164 -164 328 328')
  svg.classList.add('wheel-svg')
  const el = (tag, attrs, parent) => { const e = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.append(e); return e }
  const pt = (a, r) => [Math.sin((a * Math.PI) / 180) * r, -Math.cos((a * Math.PI) / 180) * r]
  el('circle', { r: R + 14, fill: '#1e1f22' }, svg) // el aro
  const g = el('g', { class: 'wheel-g' }, svg)
  const slices = []
  items.forEach((name, i) => {
    const a0 = (360 / n) * i
    const a1 = (360 / n) * (i + 1)
    const [x0, y0] = pt(a0, R)
    const [x1, y1] = pt(a1, R)
    const grp = el('g', { class: 'wheel-slice' }, g)
    if (n === 1) el('circle', { r: R, fill: PALETTE[0] }, grp)
    else el('path', { d: `M0 0 L${x0} ${y0} A${R} ${R} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1} Z`, fill: PALETTE[i % PALETTE.length], stroke: '#1e1f22', 'stroke-width': 1.5 }, grp)
    const mid = (a0 + a1) / 2
    const [tx, ty] = pt(mid, R * 0.6)
    const t = el('text', {
      x: tx, y: ty, transform: `rotate(${mid - 90 + (mid > 180 ? 180 : 0)} ${tx} ${ty})`, 'text-anchor': 'middle', 'dominant-baseline': 'middle', fill: '#fff',
      'font-size': n > 16 ? 9 : n > 10 ? 11 : n > 6 ? 14 : 17, 'font-weight': 800, 'paint-order': 'stroke', stroke: 'rgba(0,0,0,.35)', 'stroke-width': 2.5, 'stroke-linejoin': 'round'
    }, grp)
    t.textContent = name.length > 14 ? name.slice(0, 13) + '…' : name
    slices.push(grp)
  })
  for (let i = 0; i < n; i++) { // las luces del aro, una por cada división
    const [px, py] = pt((360 / n) * i, R + 7)
    el('circle', { cx: px, cy: py, r: 3, fill: '#f2f3f5', opacity: 0.85 }, g)
  }
  el('circle', { r: 17, fill: '#1e1f22', stroke: '#f2f3f5', 'stroke-width': 3 }, svg) // el eje
  el('path', { d: 'M0 -128 L-13 -166 L13 -166 Z', fill: '#f2f3f5', stroke: '#1e1f22', 'stroke-width': 3, 'stroke-linejoin': 'round', class: 'wheel-pin' }, svg) // la flecha, quieta
  return { svg, g, slices }
}

/** Anima con JavaScript (no con CSS): el panel se recoloca en el escenario cada vez que la vista se redibuja y una animación CSS volvería a empezar. */
function tween(ms, ease, step, finish) {
  const t0 = performance.now()
  let raf = 0
  let dead = false
  const tick = (t) => {
    if (dead) return
    const k = Math.min(1, (t - t0) / ms)
    step(ease(k))
    if (k < 1) raf = requestAnimationFrame(tick)
    else finish()
  }
  raf = requestAnimationFrame(tick)
  const fallback = setTimeout(() => { if (!dead) { step(1); finish() } }, ms + 700)
  return () => { dead = true; cancelAnimationFrame(raf); clearTimeout(fallback) }
}
const easeOut = (k) => 1 - Math.pow(1 - k, 4)

function showResult(r, by, mine = false) {
  if (r.t === 'timer' && r.ms === 0) { // parado para todos
    if (cur?.el.dataset.kind === 'timer') closeUtil()
    if (!mine) toast(by + ' ha parado el temporizador')
    return
  }
  const out = h('div.util-out')
  const box = panel('.util-result', RESULT_TITLE[r.t], ICON[r.t], (mine ? 'Tú' : by) + ' lo ha lanzado', out,
    r.t === 'timer'
      ? [h('button.btn.secondary', { type: 'button', dataset: { go: 'timerStop' }, onclick: () => run(T.stopTimer()) }, 'Parar para todos'), h('button.btn.brand', { onclick: closeUtil }, 'Cerrar')]
      : h('button.btn.brand', { onclick: closeUtil }, 'Cerrar'), { dataset: { kind: r.t, done: '' } })
  const done = (summary) => { box.dataset.done = '1'; box.dataset.result = summary }
  let cancel = null

  if (r.t === 'wheel') {
    const { svg, g, slices } = wheelSvg(r.items)
    const final = T.wheelAngle(r.items.length, r.win, r.off, 5)
    const win = h('div.util-win')
    out.append(h('div.wheel', svg), win)
    cancel = tween(5000, easeOut, (e) => { g.style.transform = `rotate(${final * e}deg)` }, () => {
      slices.forEach((x, i) => x.classList.toggle('dim', i !== r.win))
      win.replaceChildren(h('span.util-win-k', 'Le ha tocado a'), h('b', r.items[r.win]))
      done(r.items[r.win])
    })
  } else if (r.t === 'coin') {
    const face = r.r === 0 ? 'Cara' : 'Cruz'
    const coin = h('div.coin', h('div.coin-f.front', 'CARA'), h('div.coin-f.back', 'CRUZ'))
    const win = h('div.util-win')
    out.append(h('div.coin-wrap', coin), win)
    const final = r.r === 0 ? 1800 : 1980
    cancel = tween(1600, (k) => 1 - Math.pow(1 - k, 3), (e) => { coin.style.transform = `rotateY(${final * e}deg)` }, () => {
      win.replaceChildren(h('span.util-win-k', 'Ha salido'), h('b', face))
      done(face.toLowerCase())
    })
  } else if (r.t === 'dice') {
    const sum = r.rolls.reduce((a, b) => a + b, 0)
    out.append(h('div.dice', ...r.rolls.map((x) => h('div.die', String(x)))),
      h('div.util-win', `d${r.sides}`, r.rolls.length > 1 && [' · total ', h('b', String(sum))]))
    done(r.rolls.join(','))
  } else if (r.t === 'teams') {
    out.append(h('div.teams', ...r.teams.map((t, i) => h('div.team', { style: { borderColor: PALETTE[i % PALETTE.length] } },
      h('div.team-h', { style: { color: PALETTE[i % PALETTE.length] } }, 'Equipo ' + (i + 1)), ...t.map((n) => h('div.team-n', n))))))
    done(r.teams.map((t) => t.join('+')).join('|'))
  } else if (r.t === 'timer') {
    cancel = timerOut(r, out, done)
  } else if (r.t === 'order') {
    out.append(h('ol.order', ...r.list.map((n) => h('li', n))))
    done(r.list.join('>'))
  }
  present(box, cancel)
}
