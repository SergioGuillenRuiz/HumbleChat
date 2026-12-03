'use strict'
// Ventana de confirmación de Pchat: sustituye al cuadro de texto plano del sistema en las decisiones que ve la persona (compartir un puerto,
// entregar la parte de una recuperación…) para que sea breve, clara y bonita, y deja el detalle técnico tras «Más detalles».
//
// SEGURIDAD (la misma garantía que el cuadro nativo, no la aflojes): la confirmación NO la puede dar ni falsear la interfaz de Pchat.
//  · La crea el proceso principal, con su propia página (`consent.html`, sin red, CSP cerrada) y un puente MÍNIMO (`consent-preload.js`:
//    recibir lo que hay que mostrar y contestar «sí» o «no»; no puede pedir nada más).
//  · La respuesta solo vale si llega de ESA ventana y de ESA página (`event.sender`, URL del marco y un `sid` aleatorio de 128 bits): la
//    interfaz principal no tiene ningún IPC para contestar, ni puede tocar el contenido de otra ventana.
//  · Falla cerrado: cerrar la ventana, Escape, un error al abrirla, una señal de cancelación o cualquier cosa rara = «no». El foco inicial y
//    la tecla Intro están en «cancelar».
//  · Una sola a la vez (las peticiones se encolan); lo que llega se recorta y valida (`cleanSpec`) y la página lo pinta con `textContent`.
const crypto = require('crypto')

const PAGE = 'humble://app/consent.html'
const WIDTH = 480
const NO = Object.freeze({ ok: false, checked: false })
const KINDS = new Set(['ok', 'info', 'warn'])
const ICONS = new Set(['share', 'key', 'server', 'warn'])
const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').trim().slice(0, n) : '')

/** Lo que se va a enseñar, recortado y limpio (lo manda el proceso principal, pero se valida igual). */
function cleanSpec(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const points = (Array.isArray(r.points) ? r.points : []).slice(0, 40)
    .map((p) => ({ k: KINDS.has(p?.k) ? p.k : 'info', t: clip(p?.t, 220) })).filter((p) => p.t).slice(0, 5)
  const details = (Array.isArray(r.details) ? r.details : []).slice(0, 40).map((x) => clip(x, 320)).filter(Boolean).slice(0, 8)
  return {
    icon: ICONS.has(r.icon) ? r.icon : 'share',
    title: clip(r.title, 80) || 'Pchat',
    question: clip(r.question, 160) || '¿Continuar?',
    lead: clip(r.lead, 260),
    chip: clip(r.chip, 60),
    points, details,
    warning: clip(r.warning, 320),
    checkbox: clip(r.checkbox, 140),
    confirm: clip(r.confirm, 32) || 'Aceptar',
    cancel: clip(r.cancel, 32) || 'Cancelar',
    danger: r.danger === true
  }
}

/**
 * @param {object} d
 * @param {{BrowserWindow:any, ipcMain:any}} d.electron
 * @param {() => any} [d.getWin] ventana principal (de la que cuelga y a la que bloquea mientras se decide)
 * @param {string} d.preload ruta del puente mínimo
 * @param {(m:string) => void} [d.log]
 */
function createConsent(d) {
  const { BrowserWindow, ipcMain } = d.electron
  const log = d.log || (() => {})
  let current = null // { win, sid, finish, shown }
  let chain = Promise.resolve()
  let installed = false

  const sidOk = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
  const fromPage = (e) => !!current && e.sender === current.win.webContents && typeof e.senderFrame?.url === 'string' && e.senderFrame.url.startsWith(PAGE)

  function install() {
    if (installed) return
    installed = true
    ipcMain.on('consent:answer', (e, m) => {
      if (!fromPage(e) || !m || typeof m !== 'object' || !sidOk(m.sid, current.sid)) return
      current.finish({ ok: m.ok === true, checked: m.checked === true })
    })
    ipcMain.on('consent:size', (e, m) => {
      if (!fromPage(e) || !m || typeof m !== 'object' || !sidOk(m.sid, current.sid) || !Number.isFinite(m.h)) return
      current.show(Math.max(220, Math.min(760, Math.round(m.h))))
    })
  }

  function run(raw, signal) {
    install()
    return new Promise((resolve) => {
      let settled = false
      let win = null
      let timer = null
      const parentWin = d.getWin?.()
      const parent = parentWin && !parentWin.isDestroyed() && parentWin.isVisible() && !parentWin.isMinimized() ? parentWin : undefined
      const sid = crypto.randomBytes(16).toString('hex')
      const spec = cleanSpec(raw)
      const onAbort = () => finish(NO)
      function finish(r) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { signal?.removeEventListener?.('abort', onAbort) } catch {}
        if (current && current.sid === sid) current = null
        try { if (win && !win.isDestroyed()) win.destroy() } catch {}
        resolve(r === NO || !r ? NO : { ok: r.ok === true, checked: r.checked === true })
      }
      try {
        if (signal?.aborted) return finish(NO)
        win = new BrowserWindow({
          width: WIDTH, height: 360, useContentSize: true, show: false, parent, modal: !!parent,
          resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: !!parent, alwaysOnTop: !parent,
          title: spec.title, backgroundColor: '#313338', autoHideMenuBar: true,
          webPreferences: { preload: d.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false }
        })
        let shown = false
        current = {
          win, sid, finish,
          show: (h) => {
            if (settled || win.isDestroyed()) return
            win.setContentSize(WIDTH, h)
            if (!shown) { shown = true; win.show(); win.focus() }
          }
        }
        try { win.setMenuBarVisibility(false) } catch {}
        win.on('closed', () => finish(NO))
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        win.webContents.on('will-navigate', (e) => e.preventDefault())
        signal?.addEventListener?.('abort', onAbort)
        timer = setTimeout(() => { if (!shown && !settled && current) current.show(360) }, 2500) // por si la página no llega a medirse: se enseña igual
        Promise.resolve(win.loadURL(PAGE)).then(() => { if (!settled && !win.isDestroyed()) win.webContents.send('consent:spec', { sid, spec }) }).catch((e) => { log('confirmación: ' + (e?.message || e)); finish(NO) })
      } catch (e) {
        log('confirmación: ' + (e?.message || e))
        finish(NO)
      }
    })
  }

  /**
   * Enseña la ventana y devuelve `{ ok, checked }` (nunca lanza: ante cualquier fallo, `ok: false`). Se encolan: una a la vez.
   * @param {object} spec ver `cleanSpec`
   * @param {{signal?:AbortSignal}} [opts]
   */
  function ask(spec, opts = {}) {
    const p = chain.then(() => run(spec, opts.signal)).catch(() => NO)
    chain = p
    return p
  }

  /** ¿Hay una abierta ahora? (pruebas y para no apilar avisos) */
  const busy = () => !!current

  return { ask, busy }
}

module.exports = { createConsent, cleanSpec, PAGE, WIDTH }
