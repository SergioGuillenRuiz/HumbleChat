// Pizarra compartida de la llamada (interfaz). La lógica —qué se acepta, cómo se combina en cualquier orden, el tope de trazos— está en
// boardlogic.js (pura y probada). Aquí solo se dibuja y se manda lo que dibuja uno mismo a los demás de la llamada.
import { h } from '../util.js'
import { state, bus } from '../state.js'
import { sendToCall, sendToPeer } from '../voice.js'
import { layer, toast } from './overlays.js'
import { icon } from '../icons.js'
import { Board, BOARD, cleanOp } from '../boardlogic.js'

const COLORS = ['#f2f3f5', '#ed4245', '#faa61a', '#fee75c', '#3ba55d', '#5865f2', '#eb459e', '#80848e']
const COLOR_NAMES = ['blanco', 'rojo', 'naranja', 'amarillo', 'verde', 'azul', 'rosa', 'gris']
const WIDTHS = [4, 9, 20]
const WIDTH_NAMES = ['fino', 'medio', 'grueso']
const BG = '#1e1f22'
const nameOf = (id) => state.byId.get(id)?.name || 'Alguien'

const board = new Board()
let open = null // { el, close, canvas, ctx, redraw }
let dismissed = false // la persona cerró la pizarra en esta llamada: no se le vuelve a abrir sola
let lastNotice = 0
let tool = { color: 0, width: 1 }

/** Al salir de la llamada, todo se olvida. */
export function mountBoard() {
  bus.on('voice', () => { if (!state.voice) { board.reset(); dismissed = false; open?.close(); open = null } })
}

/** Lo que llega de otra persona de la llamada. Devuelve true si era de la pizarra (se haya aceptado o no). */
export function onBoardMessage(fromId, m) {
  if (!m || m.t !== 'wb') return false
  const op = cleanOp(m)
  if (!op) return true
  if (!board.apply(fromId, op)) return true
  if (open) open.redraw()
  else if (!dismissed) openBoard()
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

/** Abre la pizarra (la de verdad: lo que ya hay dibujado se ve al instante). */
export function openBoard() {
  if (open) return
  if (!state.voice) { toast('La pizarra es para los de una llamada: únete a una.', 'warn'); return }
  const { el, close } = layer('modal-bg')
  const canvas = h('canvas.board-canvas', { width: BOARD.w, height: BOARD.h })
  const ctx = canvas.getContext('2d')
  const redraw = () => { paint(ctx); status() }
  const info = h('span.muted.board-info')
  const status = () => { info.textContent = board.isEmpty ? 'Pizarra vacía. Cualquiera de la llamada puede dibujar.' : `${board.count} ${board.count === 1 ? 'trazo' : 'trazos'}` }
  const closeAll = () => { dismissed = true; open = null; close() }
  el.addEventListener('dismiss', () => { dismissed = true; open = null })

  // ── Dibujo ──
  let cur = null // trazo en curso: { pts, last }
  const at = (e) => {
    const r = canvas.getBoundingClientRect()
    return [Math.max(0, Math.min(BOARD.w, Math.round(((e.clientX - r.left) / r.width) * BOARD.w))), Math.max(0, Math.min(BOARD.h, Math.round(((e.clientY - r.top) / r.height) * BOARD.h)))]
  }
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
    else toast('La pizarra está llena: borra algo para seguir dibujando.', 'warn')
    redraw()
  }
  canvas.addEventListener('pointerup', end)
  canvas.addEventListener('pointercancel', end)

  // ── Herramientas ──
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
  } }, 'Borrar todo')
  const save = () => canvas.toBlob((b) => {
    if (!b) return
    const a = h('a', { href: URL.createObjectURL(b), download: 'pizarra.png' })
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 10000)
  }, 'image/png')

  const box = h('div.modal.board', { dataset: { kind: 'board' } },
    h('div.board-bar',
      h('b', 'Pizarra'),
      h('div.board-tools', ...swatches, h('span.board-sep'), ...widths),
      h('div.board-actions',
        h('button.btn.secondary.small', { type: 'button', dataset: { board: 'undo' }, tip: 'Quita tu último trazo', onclick: undo }, 'Deshacer'),
        wipe,
        h('button.btn.secondary.small', { type: 'button', dataset: { board: 'save' }, tip: 'Guarda la pizarra como imagen', onclick: save }, icon('download', 16), 'Guardar'),
        h('button.btn.brand.small', { type: 'button', onclick: closeAll }, 'Cerrar'))),
    h('div.board-wrap', canvas),
    h('div.board-foot', info))
  el.append(box)
  el.addEventListener('mousedown', (e) => { if (e.target === el) closeAll() })
  open = { el, close, canvas, ctx, redraw }
  redraw()
}
