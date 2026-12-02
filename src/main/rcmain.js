'use strict'
// Control remoto de pantalla — el cableado con Electron. Toda la lógica de seguridad vive en remotecontrol.js (anfitrión) y rcclient.js
// (controlador), que no conocen Electron; aquí solo se les dan las piezas reales: el DIÁLOGO NATIVO del sistema (la interfaz no puede
// contestarlo ni falsearlo), el aviso permanente en pantalla, el atajo global de emergencia, la geometría de la pantalla compartida y el
// inyector de ratón y teclado.
const path = require('path')
const { RcHost } = require('./remotecontrol')
const { RcClient } = require('./rcclient')
const inject = require('./inject')
const portal = require('./inject/portal')
const { StopNotice } = require('./dnotify')

const SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'
const SHORTCUT_TEXT = 'Ctrl+Alt+Mayús+Esc'
const BANNER = { w: 520, h: 48, margin: 12 }
const PROBE_TTL = 60_000

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {(type:string, data:object) => void} d.send hacia la interfaz
 * @param {() => import('electron').BrowserWindow|null} d.getWin
 * @param {(msg:string) => void} [d.log]
 */
function createRemoteControl(d) {
  const { BrowserWindow, dialog, globalShortcut, screen, ipcMain, Notification, clipboard } = d.electron
  const env = d.env || process.env
  const log = d.log || (() => {})
  const sink = env.HUMBLECHAT_RC_TEST === 'record' ? (d.sink || (globalThis.__hcRc = [])) : null // solo pruebas: el inyector solo apunta
  // Wayland: el ratón y el teclado se ceden por el portal del escritorio (inject/portal.js) y hay diferencias que se explican abajo
  const wayland = d.wayland ?? (process.platform === 'linux' && env.HUMBLECHAT_RC_TEST !== 'record' && portal.isWayland(env))
  const injector = new inject.SessionInjector(env, sink)
  let emergencyKey = false // ¿se pudo registrar el atajo global de emergencia en esta sesión?

  /** Pantalla entera que se está compartiendo ahora: { sourceId, displayId }. null = nada o no se puede manejar. */
  let share = null
  let probed = { at: 0, res: { ok: false, reason: 'sin comprobar' } }
  let bannerWin = null
  let bannerRect = null
  // Aviso del escritorio con botón «Detener» (Linux): una vía de parada más que no depende de «siempre encima» ni de atajos globales
  const makeNotice = d.stopNotice || (process.platform === 'linux' && env.HUMBLECHAT_RC_TEST !== 'record' ? () => new StopNotice({ env, onStop: () => host.stop('host') }) : null)
  let notice = null

  // ───────────── Geometría ─────────────
  const displayFor = (sh) => {
    if (!sh) return null
    const all = screen.getAllDisplays()
    const found = sh.displayId ? all.find((x) => String(x.id) === String(sh.displayId)) : null
    return found || (all.length === 1 ? all[0] : null)
  }
  const signature = () => {
    const x = displayFor(share)
    return x ? JSON.stringify([x.id, x.bounds, x.scaleFactor, x.rotation, screen.getAllDisplays().length]) : 'ninguna'
  }

  const display = {
    async open() {
      const disp = displayFor(share)
      if (!disp) return null
      const b = disp.bounds
      const sig0 = signature()
      if (injector.coordSpace === 'stream') {
        // Wayland: las coordenadas son las del monitor que ha cedido el portal. Tiene que ser el que Electron dice que se comparte
        // (con varios monitores no se puede saber cuál es: por eso solo se admite uno) y medir lo mismo, o no se empieza.
        const g = injector.geometry()
        if (!g || Math.abs(g.w - b.width) > 2 || Math.abs(g.h - b.height) > 2) { log(`rc: el monitor cedido por el portal (${g ? g.w + 'x' + g.h : '?'}) no coincide con el compartido (${b.width}x${b.height})`); return null }
        return {
          map: (nx, ny) => ({ x: nx * (g.w - 1), y: ny * (g.h - 1) }),
          excluded: () => false, // sin posición garantizada para el aviso no hay zona que proteger: el aviso solo sirve para parar
          stale: () => signature() !== sig0
        }
      }
      if (!injector.virtual) {
        // Lo que el sistema dice que es la posición del puntero debe coincidir con lo que dice Electron: si no, la escala no cuadra
        // (pantallas con ampliación mal reconocida) y los clics caerían donde no es. Se prefiere no empezar.
        const cur = await injector.cursor()
        const exp = screen.dipToScreenPoint(screen.getCursorScreenPoint())
        if (!cur || Math.abs(cur.x - exp.x) > 3 || Math.abs(cur.y - exp.y) > 3) { log('rc: la geometría de la pantalla no coincide'); return null }
      }
      const toDip = (nx, ny) => ({ x: Math.round(b.x + nx * (b.width - 1)), y: Math.round(b.y + ny * (b.height - 1)) })
      return {
        map: (nx, ny) => { const p = screen.dipToScreenPoint(toDip(nx, ny)); return { x: p.x, y: p.y } },
        excluded: (nx, ny) => {
          const r = bannerRect
          if (!r) return true // sin aviso no se toca nada
          const p = toDip(nx, ny)
          return p.x >= r.x - BANNER.margin && p.x <= r.x + r.width + BANNER.margin && p.y >= r.y - BANNER.margin && p.y <= r.y + r.height + BANNER.margin
        },
        stale: () => signature() !== sig0
      }
    }
  }

  // ───────────── Aviso permanente ─────────────
  const banner = {
    async show({ name }) {
      const disp = displayFor(share)
      if (!disp) throw new Error('no se sabe en qué pantalla poner el aviso')
      this.hide()
      const b = disp.bounds
      const win = new BrowserWindow({
        x: Math.round(b.x + (b.width - BANNER.w) / 2), y: b.y, width: BANNER.w, height: BANNER.h,
        frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
        skipTaskbar: true, alwaysOnTop: !wayland, show: false, hasShadow: false, title: 'Control remoto', backgroundColor: '#b3261e',
        webPreferences: { preload: path.join(__dirname, 'rcbanner-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false }
      })
      bannerWin = win
      if (!wayland) win.setAlwaysOnTop(true, 'screen-saver') // en Wayland no existe «siempre encima» para una ventana normal
      win.setMenuBarVisibility(false)
      win.on('closed', () => { if (bannerWin === win) { bannerWin = null; bannerRect = null } })
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (e) => e.preventDefault())
      await win.loadURL(`humble://app/rcbanner.html?n=${encodeURIComponent(name)}&k=${encodeURIComponent(emergencyKey ? SHORTCUT_TEXT : '')}`)
      if (bannerWin !== win || win.isDestroyed()) throw new Error('el aviso se cerró al abrirse')
      win.showInactive()
      bannerRect = win.getBounds()
      if (makeNotice) { // un extra: si el escritorio no lo admite, no pasa nada
        try { notice = makeNotice(); notice.show({ title: `${name} está controlando tu pantalla`, body: 'Para cortarlo ya, pulsa «Detener».' }).catch(() => {}) } catch { notice = null }
      }
    },
    hide() {
      const w = bannerWin
      bannerWin = null; bannerRect = null
      try { notice?.close() } catch {}
      notice = null
      if (w && !w.isDestroyed()) { try { w.destroy() } catch {} }
    },
    alive() { return !!bannerWin && !bannerWin.isDestroyed() && bannerWin.isVisible() && !bannerWin.isMinimized() }
  }

  // ───────────── Atajo de emergencia ─────────────
  const shortcut = {
    register(fn) {
      let ok = false
      try { ok = globalShortcut.register(SHORTCUT, fn) === true && globalShortcut.isRegistered(SHORTCUT) } catch { ok = false }
      emergencyKey = ok
      // En Wayland muchos escritorios no dejan atajos globales a una aplicación; ahí el permiso lo da el portal del sistema (con su
      // indicador de pantalla compartida, que corta la sesión) y el aviso trae su botón «Detener». En X11 y Windows sin atajo no se empieza.
      return ok || wayland
    },
    unregister() { emergencyKey = false; try { globalShortcut.unregister(SHORTCUT) } catch {} }
  }

  // ───────────── Diálogo nativo ─────────────
  // Portapapeles de texto: si la persona lo activó en Ajustes, el diálogo de cada sesión ofrece también copiar y pegar texto entre los dos.
  const clipSetting = () => { try { return d.getSetting?.('rcClipboard') === true } catch { return false } }
  // (en las versiones recientes de Electron el portapapeles es ASÍNCRONO: devuelve promesas; los dobles de las pruebas, no. Todo se espera.)
  const clipApi = clipboard && typeof clipboard.readText === 'function' && typeof clipboard.writeText === 'function'
    ? { read: async () => String((await clipboard.readText()) ?? ''), write: async (t) => { await clipboard.writeText(String(t)) } } : null
  // En Wayland (medido en un GNOME real) una ventana SIN foco no puede escribir en el portapapeles del sistema, y mientras te controlan no tienes
  // HumbleChat delante: como anfitrión no se ofrece. Como controlador sí vale (el portapapeles se toca justo al pulsar el botón, con la ventana delante).
  const hostClip = wayland ? null : clipApi

  async function confirm(info, signal) {
    const offerClip = !!hostClip && clipSetting()
    const win = d.getWin()
    const parent = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : undefined
    try { if (Notification.isSupported()) new Notification({ title: 'Control remoto', body: `${info.name} pide manejar tu pantalla` }).show() } catch {}
    try { win?.flashFrame(true) } catch {}
    const r = await dialog.showMessageBox(parent, {
      type: 'warning', noLink: true, title: 'Control remoto de tu pantalla', signal,
      buttons: ['Permitir esta vez', 'Rechazar', 'Rechazar y bloquear a esta persona'], defaultId: 1, cancelId: 1,
      ...(offerClip ? { checkboxLabel: 'Permitir también copiar y pegar texto entre los dos (solo texto, solo durante esta sesión)', checkboxChecked: true } : {}),
      message: `${info.name} quiere manejar tu pantalla`,
      detail: `Sala: ${info.room}\nCódigo de la persona: ${info.short}\n\n` +
        'Si aceptas, podrá mover el ratón y usar el teclado en TODA tu pantalla compartida, igual que si estuviera sentada a tu mesa: ' +
        'abrir programas, escribir, borrar archivos…\n\n' +
        (info.clash ? '⚠ OJO: hay otra persona en esta sala con un nombre igual o casi igual. Comprueba el código de arriba antes de aceptar.\n\n' : '') +
        (wayland
          ? `• Tu escritorio te enseñará ADEMÁS su propio permiso (el de pantalla y control) y un indicador mientras dure. Puedes cortarlo cuando quieras con el botón «Detener» del aviso rojo, con el indicador de pantalla compartida de tu escritorio o con ${SHORTCUT_TEXT} si tu escritorio permite atajos globales; y, si hiciera falta, desconectando la red.\n`
          : `• Mientras dure verás un aviso rojo arriba, y puedes cortarlo cuando quieras con el botón «Detener» o con ${SHORTCUT_TEXT}.\n`) +
        (offerClip ? '• Con la casilla de abajo marcada, también podrá leer y escribir el TEXTO de tu portapapeles (por ejemplo, una contraseña que acabes de copiar). Te avisaremos cada vez que lo haga. Desmárcala si no lo quieres.\n' : '') +
        '• Se corta solo a los 30 minutos o si se pierde la conexión.\n' +
        '• El permiso es solo para ahora: la próxima vez te lo volverá a preguntar.\n\n' +
        'Acepta solo si es alguien de tu confianza y lo estás esperando. Si dudas, rechaza.'
    })
    try { win?.flashFrame(false) } catch {}
    const answer = r.response === 0 ? 'allow' : r.response === 2 ? 'block' : 'deny'
    return offerClip ? { answer, clip: answer === 'allow' && r.checkboxChecked === true } : answer
  }

  // ───────────── Anfitrión y controlador ─────────────
  const cap = () => (probed.res.ok ? { ok: true } : { ok: false, reason: probed.res.reason }) // ¿puede este sistema? (si se comparte o no lo decide `host.sharing`)
  // Reloj monótono: cambiar la hora del sistema no puede alargar un permiso ni saltarse los plazos
  const mono = () => Number(process.hrtime.bigint() / 1_000_000n)
  const host = new RcHost({
    now: mono, injector, confirm, banner, shortcut, display, capability: cap, log: (m) => log('rc: ' + m), clipboard: hostClip,
    onClip: (c) => d.send('rc', { role: 'host', clipEvent: c.dir, chars: c.chars }),
    limits: env.HUMBLECHAT_RC_LIMITS ? safeJson(env.HUMBLECHAT_RC_LIMITS) : undefined, // solo para ACORTAR plazos en pruebas
    onState: (s) => d.send('rc', { role: 'host', ...s })
  })
  const client = new RcClient({
    now: mono, limits: env.HUMBLECHAT_RC_LIMITS ? safeJson(env.HUMBLECHAT_RC_LIMITS) : undefined,
    onClipText: (text) => { Promise.resolve().then(() => clipApi?.write(text)).catch(() => {}) }, // lo que PEDIMOS al anfitrión: se deja en NUESTRO portapapeles
    emit: (s) => d.send('rc', { role: 'client', ...s })
  })
  const timer = setInterval(() => { host.tick(); client.tick() }, 500)
  timer.unref?.()

  /** Los dos mensajes de «latido» y «fin» sirven en los dos sentidos: cada lado solo hace caso a los de SU sesión. */
  function ctxOf(node, room, from) {
    return {
      id: room.id, short: from.slice(0, 8), room: room.name,
      get name() { return node.store.names.get(from)?.name || node.peers.get(from)?.name || 'Alguien' },
      // ¿hay en la sala otra persona con un nombre igual o casi igual? (quien pide control podría hacerse pasar por un amigo)
      get clash() { const k = nameKey(this.name); return node.members().some((m) => m.id !== from && nameKey(m.name) === k) },
      send: (m) => node.rcSend(from, m),
      inCall: () => !!node.voice && !!node.peers.get(from)?.voice && node.peers.get(from).voice.ch === node.voice.ch,
      connected: () => node.peers.has(from)
    }
  }
  function onNodeMessage(node, room, from, raw) {
    const ctx = ctxOf(node, room, from)
    host.onMessage(from, raw, ctx)
    client.onMessage(from, raw, ctx)
  }
  function peerGone(room, from) { host.peerGone(from, room.id); client.hostGone(from, room.id) }

  // ───────────── Lo que se puede pedir desde la interfaz ─────────────
  /** Última comprobación del escritorio (sin abrir sesión ni diálogos), con un breve caché. */
  async function check() {
    if (Date.now() - probed.at > (probed.res.ok ? PROBE_TTL : 20_000)) probed = { at: Date.now(), res: await inject.probe(env, sink) }
    return probed.res
  }

  /**
   * La interfaz avisa de que se comparte (o se deja de compartir) una pantalla. Solo se puede ceder una PANTALLA ENTERA:
   *  · X11 y Windows: lo dice el selector (`sourceId` = «screen:…»).
   *  · Wayland: Chromium da a TODA captura del portal el tipo «ventana» (id «window:…:s», displaySurface «window»), aunque sea un
   *    monitor entero (medido en un GNOME real), así que no se puede fiar de eso. Lo que sí se sabe es el TAMAÑO de lo que llega
   *    (`shape` = { w, h } del FOTOGRAMA real —no de getSettings(), que con «crop-and-scale» devuelve lo pedido: 2560x1440 sobre un
   *    monitor de 1920x1080— y { cw, ch } = el límite de resolución pedido, al que Chromium encoge la imagen si el monitor es mayor):
   *    solo se cede si cubre el monitor entero, y solo si hay UN monitor (con varios no se sabe cuál de ellos se comparte).
   */
  async function setShare(on, sourceId, shape) {
    if (!on) { share = null; host.setSharing(false); return { rc: false } }
    share = null
    host.setSharing(false)
    const NO_WINDOW = { rc: false, reason: 'solo se puede manejar una pantalla entera, no una ventana' }
    if (wayland) {
      const all = screen.getAllDisplays()
      if (all.length !== 1) return { rc: false, reason: 'en Wayland, con varios monitores todavía no se puede saber cuál estás compartiendo' }
      const disp = all[0]
      const sf = disp.scaleFactor || 1
      const w = Number(shape?.w); const h = Number(shape?.h)
      const cw = Number(shape?.cw) || 0; const ch = Number(shape?.ch) || 0 // límite de resolución pedido: Chromium encoge la imagen para que quepa en él (un 4K con escala 200 % llega a 2560x1440)
      const fit = (bw, bh) => { const f = cw > 0 && ch > 0 ? Math.min(1, cw / bw, ch / bh) : 1; return [Math.round(bw * f), Math.round(bh * f)] }
      const covers = [1, sf].some((k) => {
        const bw = disp.bounds.width * k; const bh = disp.bounds.height * k
        return [[bw, bh], fit(bw, bh)].some(([x, y]) => Math.abs(w - x) <= 2 && Math.abs(h - y) <= 2)
      })
      if (!covers) return { rc: false, reason: 'solo se puede manejar una pantalla entera: lo que compartes no cubre el monitor entero' }
      const res = await check()
      if (!res.ok) return { rc: false, reason: res.reason }
      share = { sourceId: 'wayland', displayId: '' }
      if (!displayFor(share)) { share = null; return { rc: false, reason: 'no se sabe qué pantalla es' } }
      host.setSharing(true)
      return { rc: true }
    }
    const sid = typeof sourceId === 'string' ? sourceId : ''
    if (!sid.startsWith('screen:')) return NO_WINDOW
    const info = d.screenInfo?.(sid)
    if (!info) return { rc: false, reason: 'no se sabe qué pantalla es' }
    const res = await check()
    if (!res.ok) return { rc: false, reason: res.reason }
    const cand = { sourceId: sid, displayId: info.displayId }
    if (!displayFor(cand)) return { rc: false, reason: 'no se sabe qué pantalla es' }
    share = cand
    host.setSharing(true)
    return { rc: true }
  }

  /** Para Diagnóstico: ¿puede este equipo ceder el control, y si no, por qué? */
  async function diagnose() {
    const res = await check().catch((e) => ({ ok: false, reason: String(e?.message || e) }))
    const kind = wayland ? 'Wayland (portal del escritorio)' : process.platform === 'win32' ? 'Windows' : 'X11'
    const extra = wayland && res.ok && screen.getAllDisplays().length !== 1 ? 'pero con varios monitores todavía no se puede en Wayland' : ''
    return { ok: !!res.ok && !extra, kind, reason: extra || res.reason || '' }
  }

  function register(handle) {
    const dim = (x) => (Number.isFinite(x) ? Math.min(65536, Math.max(0, Math.round(x))) : 0)
    handle('rc:share', (_e, on, sourceId, shape) => setShare(!!on, typeof sourceId === 'string' ? sourceId.slice(0, 80) : null, shape && Number.isFinite(shape.w) && Number.isFinite(shape.h) ? { w: dim(shape.w), h: dim(shape.h), cw: dim(shape.cw), ch: dim(shape.ch) } : null))
    handle('rc:request', (_e, hostId) => {
      const node = d.getNode(); const room = d.getRoom()
      if (!node || !room || typeof hostId !== 'string') return false
      return client.request(hostId, { id: room.id, send: (m) => node.rcSend(hostId, m), connected: () => node.peers.has(hostId) })
    })
    handle('rc:input', (_e, evs) => client.input(evs))
    handle('rc:stop', () => { client.stop('stop') })
    // Portapapeles de texto (solo si el anfitrión lo permitió en el diálogo de esta sesión): el texto nunca pasa por la interfaz
    handle('rc:clipPush', async () => { try { return !!clipApi && client.clipPush(await clipApi.read()) } catch (e) { log('rc: no se pudo enviar el portapapeles: ' + (e?.message || e)); return false } })
    handle('rc:clipPull', () => !!clipApi && client.clipPull())
    handle('rc:hostStop', () => { host.stop('host') })
    ipcMain.on('rc:banner-stop', (e) => { if (bannerWin && !bannerWin.isDestroyed() && e.sender === bannerWin.webContents) host.stop('host') })
  }

  /** Salir de la aplicación, colgar o recargar la interfaz: todo se corta. */
  function stopAll(why = 'quit') {
    try { host.stop(why) } catch {}
    try { client.stop('stop') } catch {}
    try { banner.hide(); shortcut.unregister(); injector.close() } catch {}
  }

  return { hostClipOk: !!hostClip, host, client, register, onNodeMessage, peerGone, setShare, diagnose, stopAll, shutdown: () => { clearInterval(timer); stopAll('quit') }, SHORTCUT, SHORTCUT_TEXT }
}

/** Nombre sin mayúsculas, tildes, espacios ni signos: dos nombres que se ven iguales dan la misma clave. */
const nameKey = (n) => String(n || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function safeJson(s) { try { return JSON.parse(s) } catch { return undefined } }

module.exports = { createRemoteControl }
