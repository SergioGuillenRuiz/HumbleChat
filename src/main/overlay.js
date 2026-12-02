'use strict'
// Superposición de «quién habla»: una ventanita transparente, siempre encima, que NO recibe clics ni el teclado, en una esquina de la pantalla.
// Solo existe en Windows y en Linux con X11 (en Wayland el sistema no deja a una aplicación dibujar encima de otras ventanas).
// Es solo un espejo: la interfaz principal le manda ya las filas listas (nombre, color, si habla) y esta ventana no puede pedir nada de vuelta;
// su página no tiene más puente que «recibir datos». Lo que llega se valida en overlaygeom.js. No se ve con HumbleChat delante (ahí ya se ve
// la llamada) ni fuera de una llamada, y nunca se queda abierta si se apaga el ajuste.
const path = require('path')
const G = require('./overlaygeom')

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {() => import('electron').BrowserWindow|null} d.getMainWin
 * @param {() => object} d.getSettings  los ajustes de la aplicación (settings.all())
 * @param {boolean} d.supported         ¿puede este sistema dibujar encima de otras ventanas?
 * @param {boolean} [d.alwaysShow]      solo pruebas: se ve aunque HumbleChat esté delante
 */
function createOverlay(d) {
  const { BrowserWindow, screen } = d.electron
  let win = null
  let rows = null // filas actuales (limpias) o null si no hay llamada / nada que enseñar
  let more = 0

  const prefs = () => G.cleanPrefs(d.getSettings())
  const appInFront = () => { const w = d.getMainWin(); return !!w && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused() }

  function destroy() {
    const w = win
    win = null
    if (w && !w.isDestroyed()) { try { w.destroy() } catch {} }
  }

  function ensure() {
    if (win && !win.isDestroyed()) return win
    const w = new BrowserWindow({
      width: 10, height: 10, show: false, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true, title: 'Superposición', backgroundColor: '#00000000',
      webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false }
    })
    win = w
    w.setAlwaysOnTop(true, 'screen-saver')
    try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch {}
    w.setIgnoreMouseEvents(true) // ni un clic: lo que hay debajo (el juego) lo recibe todo
    w.setMenuBarVisibility(false)
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    w.on('closed', () => { if (win === w) win = null })
    w.loadURL('humble://app/overlay.html').catch(() => {})
    return w
  }

  /** Pone la ventana como toca ahora (la crea, la mueve, le manda las filas, la esconde o la cierra). */
  function sync() {
    const p = prefs()
    if (!d.supported || !p.on) return destroy()
    if (!rows || !rows.length || (!d.alwaysShow && appInFront())) { if (win && !win.isDestroyed() && win.isVisible()) win.hide(); return }
    const w = ensure()
    const wa = screen.getPrimaryDisplay().workArea
    w.setBounds(G.bounds(wa, p.corner, p.size, rows.length, more > 0))
    const send = () => { if (!w.isDestroyed()) w.webContents.send('overlay:data', { rows, more, size: p.size }) }
    if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send); else send()
    if (!w.isVisible()) w.showInactive() // sin quitarle el foco al juego
  }

  return {
    /** La interfaz manda las filas (o null: sin llamada). */
    update(u) {
      const c = G.cleanUpdate(u)
      rows = c ? c.rows : null
      more = c ? c.more : 0
      sync()
    },
    /** Cambió algo que afecta (un ajuste, la ventana principal pasó delante o detrás). */
    refresh: sync,
    close() { rows = null; destroy() },
    /** Para pruebas. */
    get window() { return win && !win.isDestroyed() ? win : null }
  }
}

module.exports = { createOverlay }
