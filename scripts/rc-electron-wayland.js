'use strict'
// Comprobaciones REALES con Electron en un escritorio Wayland (las que no se pueden simular): ¿se puede registrar el atajo global de
// emergencia?, ¿qué id de fuente devuelve el portal de CAPTURA y qué dice `displaySurface`? De ahí depende que aparezca «Pedir control».
//   npx electron scripts/rc-electron-wayland.js
// Enseña el diálogo de compartir pantalla del escritorio (hay que elegir el monitor) y no abre ninguna ventana visible.
const { app, BrowserWindow, session, desktopCapturer, globalShortcut, screen } = require('electron')
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

app.commandLine.appendSwitch('ozone-platform-hint', 'auto')
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer')
if (process.env.HUMBLECHAT_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox')
const out = { session: process.env.XDG_SESSION_TYPE, desktop: process.env.XDG_CURRENT_DESKTOP, electron: process.versions.electron, appName: app.getName() }
const log = (...a) => console.log(...a)

app.whenReady().then(async () => {
  out.displays = screen.getAllDisplays().map((d) => ({ id: d.id, bounds: d.bounds, scale: d.scaleFactor }))
  // 1) El atajo global de emergencia
  const KEY = 'CommandOrControl+Alt+Shift+Escape'
  try { out.atajo = { registrado: globalShortcut.register(KEY, () => {}) === true, isRegistered: globalShortcut.isRegistered(KEY) }; globalShortcut.unregister(KEY) } catch (e) { out.atajo = { error: String(e.message || e) } }
  log('atajo:', JSON.stringify(out.atajo))

  // 2) La captura de pantalla por el portal, igual que la aplicación
  try { spawn('notify-send', ['HumbleChat · prueba', 'Elige el MONITOR entero (pestaña Pantalla) en el diálogo de compartir de GNOME y pulsa Compartir.'], { stdio: 'ignore' }).on('error', () => {}) } catch {}
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
      out.fuentes = sources.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id }))
      log('fuentes:', JSON.stringify(out.fuentes))
      cb(sources.length ? { video: sources[0] } : null)
    } catch (e) { out.errorFuentes = String(e.message || e); cb(null) }
  }, { useSystemPicker: false })
  // Hace falta un origen seguro (file://): en una página data: no existe navigator.mediaDevices
  const page = path.join(__dirname, 'rc-probe.html')
  fs.writeFileSync(page, '<!doctype html><title>rc</title>')
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  await win.loadFile(page)
  try {
    out.captura = await win.webContents.executeJavaScript(`(async () => {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: true })
      const t = s.getVideoTracks()[0]
      const r = { settings: t.getSettings(), label: t.label }
      s.getTracks().forEach((x) => x.stop())
      return r
    })()`, true)
  } catch (e) { out.captura = { error: String(e.message || e) } }
  log('captura:', JSON.stringify(out.captura))

  // 3) La lógica de producción (rcmain.js) con el Electron y el portal REALES: ¿qué diagnostica y se cedería esta captura?
  try {
    const { createRemoteControl } = require('../src/main/rcmain')
    const rc = createRemoteControl({ electron: require('electron'), send: () => {}, getWin: () => null, getNode: () => null, getRoom: () => null, screenInfo: () => null, log: (m) => log('rc:', m) })
    const st = out.captura?.settings || {}
    out.rc = { diagnostico: await rc.diagnose(), cederia: await rc.setShare(true, null, { w: st.width, h: st.height }), conVentanaPequena: await rc.setShare(true, null, { w: 800, h: 600 }) }
    rc.shutdown()
  } catch (e) { out.rc = { error: String(e.message || e) } }
  log('rc:', JSON.stringify(out.rc))
  try { fs.rmSync(page, { force: true }) } catch {}
  log('RESULTADO ' + JSON.stringify(out))
  app.exit(0)
})
setTimeout(() => { log('RESULTADO (tiempo agotado) ' + JSON.stringify(out)); app.exit(2) }, 150000).unref()
