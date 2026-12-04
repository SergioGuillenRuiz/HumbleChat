// Pizarra compartida de la llamada (interfaz). La lógica —qué se acepta, cómo se combina en cualquier orden, el tope de trazos— está en
// boardlogic.js (pura y probada). Aquí solo se dibuja y se manda lo que dibuja uno mismo a los demás de la llamada.
import { h } from '../util.js'
import { state, bus } from '../state.js'
import { sendToCall, sendToPeer } from '../voice.js'
import { toast } from './overlays.js'
import { icon } from '../icons.js'
import { Board, BOARD, cleanOp, toBoard } from '../boardlogic.js'

const COLORS = ['#f2f3f5', '#ed4245', '#faa61a', '#fee75c', '#3ba55d', '#5865f2', '#eb459e', '#80848e']
const COLOR_NAMES = ['blanco', 'rojo', 'naranja', 'amarillo', 'verde', 'azul', 'rosa', 'gris']
const WIDTHS = [4, 9, 20]
const WIDTH_NAMES = ['fino', 'medio', 'grueso']
const BG = '#1e1f22'
const nameOf = (id) => state.byId.get(id)?.name || 'Alguien'

const board = new Board()
let shown = false // la pizarra está a la vista en la sala (en el escenario de la llamada, no en una ventana)
let ui = null // el lienzo y sus manejadores: se crean una vez por llamada y se reutilizan en cada redibujado de la vista
let dismissed = false // la persona cerró la pizarra en esta llamada: no se le vuelve a abrir sola
let lastNotice = 0
let tool = { color: 0, width: 1 }

/** Al salir de la llamada, todo se olvida. */
export function mountBoard() {
  bus.on('voice', () => { if (!state.voice) { board.reset(); dismissed = false; shown = false; ui = null } })
}

/** Lo que llega de otra persona de la llamada. Devuelve true si era de la pizarra (se haya aceptado o no). */
export function onBoardMessage(fromId, m) {
  if (!m || m.t !== 'wb') return false
  const op = cleanOp(m)
  if (!op) return true
  if (!board.apply(fromId, op)) return true
  if (shown) ui?.redraw()
  else if (!dismissed) showBoard(true)
  else if (Date.now() - lastNotice > 60000) { lastNotice = Date.now(); toast(`${nameOf(fromId)} está dibujando en la pizarra (Utilidades → Pizarra).`, 'info', 4000) }
  return true
}

/** Alguien nuevo entra en la llamada: si hay algo dibujado, se le cuenta. */
export function onBoardLink(id) {
  for (const m of board.snapshot()) sendToPeer(id, { k: 'util', d: m })
}

const send = (op) => sendToCall({ k: 'util', d: op })

function drawStroke(ctx, s) {
  ctx.strokeStyle = ctx.fillStyle = COLORS[s.c]
  ctx.lineWidth = WIDTHS[s.w]
  ctx.beginPath()
  ctx.moveTo(s.p[0][0], s.p[0][1])
  if (s.p.length === 1) { ctx.arc(s.p[0][0], s.p[0][1], WIDTHS[s.w] / 2, 0, Math.PI * 2); ctx.fill(); return }
  for (let i = 1; i < s.p.length; i++) ctx.lineTo(s.p[i][0], s.p[i][1])
  ctx.stroke()
}

function paint(ctx) {
  ctx.fillStyle = BG
  ctx.fillRect(0, 0, BOARD.w, BOARD.h)
  ctx.lineCap = ctx.lineJoin = 'round'
  for (const s of board.visible()) drawStroke(ctx, s)
}

/** ¿Está la pizarra a la vista? (la vista de la llamada la pone en el escenario) */
export const boardShown = () => shown && !!state.voice

/** Pone o quita la pizarra del escenario de la llamada y la vista se redibuja. */
function showBoard(on) {
  shown = on
  if (on) dismissed = false
  bus.emit('voice')
}

/** Abre la pizarra (la de verdad: lo que ya hay dibujado se ve al instante). Se ve en la propia sala, con la gente de la llamada debajo. */
export function openBoard() {
  if (!state.voice) { toast('La pizarra es para los de una llamada: únete a una.', 'warn'); return }
  if (shown) return
  showBoard(true)
}

const closeBoard = () => { dismissed = true; showBoard(false) }

/** El lienzo y su dibujo a mano alzada. Se crea una sola vez por llamada (la vista se redibuja a menudo y no puede perder lo que hay pintado). */
function makeUi() {
  const canvas = h('canvas.board-canvas', { width: BOARD.w, height: BOARD.h })
  const ctx = canvas.getContext('2d')
  const info = h('span.board-info')
  const status = () => { info.textContent = board.isEmpty ? 'Pizarra vacía. Cualquiera de la llamada puede dibujar.' : `${board.count} ${board.count === 1 ? 'trazo' : 'trazos'}` }
  const redraw = () => { paint(ctx); status() }

  let cur = null // trazo en curso: { pts, pid }
  const at = (e) => toBoard(canvas.getBoundingClientRect(), e.clientX, e.clientY)
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || cur) return
    canvas.setPointerCapture(e.pointerId)
    const p = at(e)
    cur = { pts: [p], pid: e.pointerId }
    ctx.lineCap = ctx.lineJoin = 'round'
    drawStroke(ctx, { c: tool.color, w: tool.width, p: [p] })
  })
  canvas.addEventListener('pointermove', (e) => {
    if (!cur || e.pointerId !== cur.pid) return
    const p = at(e)
    const q = cur.pts.at(-1)
    if (Math.hypot(p[0] - q[0], p[1] - q[1]) < 3) return // los puntos casi iguales no aportan nada
    if (cur.pts.length >= 2000) return // un trazo infinito no se guarda entero (se simplifica al soltar)
    cur.pts.push(p)
    drawStroke(ctx, { c: tool.color, w: tool.width, p: [q, p] }) // solo el último tramo: no se repinta todo
  })
  const end = (e) => {
    if (!cur || e.pointerId !== cur.pid) return
    const pts = cur.pts
    cur = null
    const op = board.strokeOp(tool.color, tool.width, pts)
    if (board.apply(state.me.id, op)) send(op)
    else toast(board.count >= BOARD.maxStrokes ? 'La pizarra está llena: borra algo para seguir dibujando.' : 'Vas demasiado deprisa: espera un momento.', 'warn')
    redraw()
  }
  canvas.addEventListener('pointerup', end)
  canvas.addEventListener('pointercancel', end)
  return { canvas, ctx, info, redraw }
}

/** El escenario de la pizarra para la vista de la llamada: barra de herramientas, lienzo y, debajo, la gente de la llamada. */
export function boardStage(strip) {
  if (!ui) { ui = makeUi(); ui.redraw() }
  const { canvas, info, redraw } = ui
  const swatches = COLORS.map((c, i) => h('button.sw' + (i === tool.color ? '.on' : ''), { type: 'button', style: { background: c }, tip: COLOR_NAMES[i], 'aria-label': 'Color ' + COLOR_NAMES[i], dataset: { color: i }, onclick: () => { tool.color = i; mark() } }))
  const widths = WIDTHS.map((w, i) => h('button.wd' + (i === tool.width ? '.on' : ''), { type: 'button', tip: 'Trazo ' + WIDTH_NAMES[i], 'aria-label': 'Trazo ' + WIDTH_NAMES[i], dataset: { width: i }, onclick: () => { tool.width = i; mark() } }, h('i', { style: { width: Math.max(3, w * 0.7) + 'px', height: Math.max(3, w * 0.7) + 'px' } })))
  const mark = () => { swatches.forEach((b, i) => b.classList.toggle('on', i === tool.color)); widths.forEach((b, i) => b.classList.toggle('on', i === tool.width)) }
  const undo = () => {
    const s = board.lastMine(state.me.id)
    if (!s) { toast('No tienes ningún trazo que deshacer.', 'info', 2500); return }
    const op = { t: 'wb', o: 'u', n: s.n }
    board.apply(state.me.id, op)
    send(op)
    redraw()
  }
  let armed = 0
  const wipe = h('button.btn.secondary.small', { type: 'button', dataset: { board: 'clear' }, tip: 'Borra la pizarra de todos los de la llamada', onclick: () => {
    if (board.isEmpty) return
    if (Date.now() - armed > 3000) { armed = Date.now(); wipe.textContent = '¿Seguro? Borra para todos'; setTimeout(() => { wipe.textContent = 'Borrar todo' }, 3000); return }
    armed = 0; wipe.textContent = 'Borrar todo'
    const op = board.clearOp()
    board.apply(state.me.id, op)
    send(op)
    redraw()
  } }, icon('eraser', 14), 'Borrar todo')
  const save = () => canvas.toBlob((b) => {
    if (!b) return
    const a = h('a', { href: URL.createObjectURL(b), download: 'pizarra.png' })
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 10000)
  }, 'image/png')
  redraw()
  return h('div.stage.board-stage', { dataset: { kind: 'board' } },
    h('div.board-bar',
      h('div.board-tools', ...swatches, h('span.board-sep'), ...widths),
      h('div.board-actions',
        h('button.btn.secondary.small', { type: 'button', dataset: { board: 'undo' }, tip: 'Quita tu último trazo', onclick: undo }, icon('undo', 14), 'Deshacer'),
        wipe,
        h('button.btn.secondary.small', { type: 'button', dataset: { board: 'save' }, tip: 'Guarda la pizarra como imagen', onclick: save }, icon('download', 14), 'Guardar'),
        h('button.btn.brand.small', { type: 'button', dataset: { board: 'close' }, tip: 'Vuelve a ver a la gente de la llamada', onclick: closeBoard }, 'Cerrar pizarra'))),
    h('div.board-wrap', canvas),
    h('div.board-foot', info),
    strip)
}
