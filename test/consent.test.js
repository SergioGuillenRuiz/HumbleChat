'use strict'
// La ventana de confirmación (src/main/consentwin.js) con un Electron de mentira: lo que importa es que SOLO la respuesta de esa ventana y
// de esa página cuente, que cualquier cosa rara sea un «no» y que lo que se enseña llegue recortado y limpio.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createConsent, cleanSpec, PAGE } = require('../src/main/consentwin')

/** Electron de mentira: `BrowserWindow` guarda las ventanas creadas y `ipcMain` los manejadores. */
function fake({ loadFails = false } = {}) {
  const wins = []
  const handlers = {}
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.opts = opts; this.destroyed = false; this.visible = false; this.sent = []; this.sizes = []
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: (fn) => { this.openHandler = fn }, send: (ch, m) => this.sent.push([ch, m]) })
      wins.push(this)
    }
    loadURL() { return loadFails ? Promise.reject(new Error('no carga')) : Promise.resolve() }
    setMenuBarVisibility() {}
    setContentSize(w, h) { this.sizes.push([w, h]) }
    show() { this.visible = true }
    focus() {}
    isDestroyed() { return this.destroyed }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed') }
  }
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn } }
  return { wins, handlers, electron: { BrowserWindow, ipcMain } }
}
const tick = () => new Promise((r) => setImmediate(r))
const from = (win, url = PAGE) => ({ sender: win.webContents, senderFrame: { url } })
const sidOf = (win) => win.sent.find((s) => s[0] === 'consent:spec')[1].sid

async function open(f, spec = { question: '¿Seguro?' }, opts) {
  const c = createConsent({ electron: f.electron, getWin: () => null, preload: '/p.js' })
  const p = c.ask(spec, opts)
  await tick(); await tick()
  return { c, p, win: f.wins.at(-1) }
}

test('al aceptar desde su propia ventana y su página devuelve sí (con el estado de la casilla)', async () => {
  const f = fake()
  const { p, win } = await open(f)
  assert.equal(win.opts.webPreferences.contextIsolation, true)
  assert.equal(win.opts.webPreferences.sandbox, true)
  assert.equal(win.opts.webPreferences.nodeIntegration, false)
  assert.deepEqual(win.openHandler(), { action: 'deny' })
  f.handlers['consent:answer'](from(win), { sid: sidOf(win), ok: true, checked: true })
  assert.deepEqual(await p, { ok: true, checked: true })
  assert.equal(win.destroyed, true)
})

test('la ventana se enseña cuando la página dice cuánto mide (acotado) y no antes', async () => {
  const f = fake()
  const { p, win } = await open(f)
  assert.equal(win.visible, false)
  f.handlers['consent:size'](from(win), { sid: sidOf(win), h: 100000 })
  assert.equal(win.visible, true)
  assert.deepEqual(win.sizes.at(-1), [480, 760])
  f.handlers['consent:size'](from(win), { sid: sidOf(win), h: 5 })
  assert.deepEqual(win.sizes.at(-1), [480, 220])
  f.handlers['consent:answer'](from(win), { sid: sidOf(win), ok: false })
  assert.deepEqual(await p, { ok: false, checked: false })
})

test('no cuenta la respuesta de otra ventana, de otra página, con otro sid, ni mal formada', async () => {
  const f = fake()
  const { p, win } = await open(f)
  const sid = sidOf(win)
  const otra = { webContents: new EventEmitter() }
  f.handlers['consent:answer'](from(otra), { sid, ok: true }) // otra ventana (p. ej. la interfaz principal)
  f.handlers['consent:answer'](from(win, 'humble://app/index.html'), { sid, ok: true }) // otra página en la misma ventana
  f.handlers['consent:answer']({ sender: win.webContents }, { sid, ok: true }) // sin marco
  f.handlers['consent:answer'](from(win), { sid: 'x'.repeat(32), ok: true }) // sid falso
  f.handlers['consent:answer'](from(win), { sid: 5, ok: true })
  f.handlers['consent:answer'](from(win), null)
  f.handlers['consent:answer'](from(win), 'ok')
  f.handlers['consent:size'](from(otra), { sid, h: 300 })
  assert.equal(win.visible, false, 'ni el tamaño lo mueve otra ventana')
  let resuelto = false
  p.then(() => { resuelto = true })
  await tick()
  assert.equal(resuelto, false, 'nada de eso contesta')
  f.handlers['consent:answer'](from(win), { sid, ok: true, checked: 'si' }) // lo que no es exactamente true no cuenta
  assert.deepEqual(await p, { ok: true, checked: false })
})

test('solo «ok === true» es un sí: cualquier otra cosa es no', async () => {
  for (const ok of [1, 'true', {}, [], null, undefined, 'sí']) {
    const f = fake()
    const { p, win } = await open(f)
    f.handlers['consent:answer'](from(win), { sid: sidOf(win), ok })
    assert.deepEqual(await p, { ok: false, checked: false }, String(ok))
  }
})

test('falla cerrado: cerrar la ventana, una señal de cancelación o un error al abrirla son un no', async () => {
  let f = fake()
  let r = await open(f)
  r.win.destroy()
  assert.deepEqual(await r.p, { ok: false, checked: false })

  f = fake()
  const ac = new AbortController()
  r = await open(f, undefined, { signal: ac.signal })
  ac.abort()
  assert.deepEqual(await r.p, { ok: false, checked: false })
  assert.equal(r.win.destroyed, true)

  f = fake()
  const ya = new AbortController(); ya.abort()
  r = await open(f, undefined, { signal: ya.signal })
  assert.deepEqual(await r.p, { ok: false, checked: false })

  f = fake({ loadFails: true })
  r = await open(f)
  assert.deepEqual(await r.p, { ok: false, checked: false })

  f = fake()
  f.electron.BrowserWindow = class { constructor() { throw new Error('sin ventanas') } }
  const c = createConsent({ electron: f.electron, getWin: () => null, preload: '/p.js' })
  assert.deepEqual(await c.ask({}), { ok: false, checked: false })
})

test('una a la vez: la segunda espera a que se conteste la primera, y cada respuesta es de la suya', async () => {
  const f = fake()
  const c = createConsent({ electron: f.electron, getWin: () => null, preload: '/p.js' })
  const a = c.ask({ question: 'A' })
  const b = c.ask({ question: 'B' })
  await tick(); await tick()
  assert.equal(f.wins.length, 1, 'solo hay una abierta')
  assert.equal(c.busy(), true)
  f.handlers['consent:answer'](from(f.wins[0]), { sid: sidOf(f.wins[0]), ok: true })
  assert.equal((await a).ok, true)
  await tick(); await tick()
  assert.equal(f.wins.length, 2)
  f.handlers['consent:answer'](from(f.wins[0]), { sid: sidOf(f.wins[0]), ok: true }) // la respuesta de la ventana ya cerrada no cuenta
  f.handlers['consent:answer'](from(f.wins[1]), { sid: sidOf(f.wins[1]), ok: false })
  assert.equal((await b).ok, false)
  assert.equal(c.busy(), false)
})

test('cuelga de la ventana principal solo si se ve; si no, queda siempre encima', async () => {
  const f = fake()
  const visible = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false }
  let c = createConsent({ electron: f.electron, getWin: () => visible, preload: '/p.js' })
  c.ask({}); await tick(); await tick()
  assert.equal(f.wins[0].opts.parent, visible)
  assert.equal(f.wins[0].opts.modal, true)
  const oculta = { isDestroyed: () => false, isVisible: () => false, isMinimized: () => false }
  c = createConsent({ electron: f.electron, getWin: () => oculta, preload: '/p.js' })
  c.ask({}); await tick(); await tick()
  assert.equal(f.wins[1].opts.parent, undefined)
  assert.equal(f.wins[1].opts.alwaysTop ?? f.wins[1].opts.alwaysOnTop, true)
})

test('lo que se enseña se recorta y se limpia (controles, direccionales y tamaños) y los tipos raros caen en valores seguros', () => {
  const s = cleanSpec({
    icon: 'hack', title: 'x'.repeat(500), question: 'a‮b\u0000c\nd', lead: 5, chip: null,
    points: [{ k: 'zzz', t: 'uno' }, { k: 'ok', t: '' }, 'texto', null, ...Array(20).fill({ k: 'warn', t: 'y'.repeat(900) })],
    details: ['a', 5, '', 'b'.repeat(900), ...Array(20).fill('c')], warning: 'w'.repeat(900), checkbox: 'k'.repeat(900), confirm: '', cancel: undefined, danger: 'sí'
  })
  assert.equal(s.icon, 'share')
  assert.equal(s.title.length, 80)
  assert.equal(s.question, 'a b c d')
  assert.deepEqual([s.lead, s.chip], ['', ''])
  assert.equal(s.points.length, 5)
  assert.deepEqual(s.points[0], { k: 'info', t: 'uno' })
  assert.ok(s.points.every((p) => p.t.length <= 220 && ['ok', 'info', 'warn'].includes(p.k)))
  assert.ok(s.details.length <= 8 && s.details.every((d) => d.length <= 320))
  assert.equal(s.warning.length, 320)
  assert.equal(s.checkbox.length, 140)
  assert.deepEqual([s.confirm, s.cancel, s.danger], ['Aceptar', 'Cancelar', false])
  assert.equal(cleanSpec(null).question, '¿Continuar?')
})
