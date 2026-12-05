'use strict'
const { app, BrowserWindow, ipcMain, protocol, session, shell, desktopCapturer, powerMonitor, Notification, Menu, dialog, nativeImage, safeStorage } = require('electron')
require('./envguard').guard(app) // LO PRIMERO: en la aplicación instalada se ignoran las variables HUMBLECHAT_* de pruebas
const path = require('path')
const fs = require('fs')
const os = require('os')
const { ChatNode } = require('../core/node')
const { findGroupKey, generateKey, formatCode, parseCode, fingerprint } = require('../core/groupkey')
const { checkNat, EXPLAIN } = require('../core/natcheck')
const { createSettings } = require('./settings')
const perfSampler = require('./perfsample').createSampler()
const overlayGeom = require('./overlaygeom')
const OVERLAY_OK = overlayGeom.supported() && !process.env.HUMBLECHAT_FAKE_NO_OVERLAY // (la variable solo la usan las pruebas: simula Wayland sin arrancar Wayland)
const { createOverlay } = require('./overlay')
const { startUpdates } = require('./updates')
const { UdpTunnels } = require('./udptunnel')
const { RoomStore } = require('./rooms')
const { Vault } = require('../core/vault')
const { gameByPort } = require('../core/gamecatalog')
const backup = require('../core/backup')
const { safetyCode } = require('../core/safety')
const { buildExport, safeFileName } = require('../core/exporthtml')
const { loadVaultKey, VaultLocked } = require('./vaultkey')
const { RoomHub } = require('./roomhub')
const { createStorage } = require('./storage')
const { osIdleSeconds } = require('./idle')
const { createMusicPlayer } = require('./musicplayer')
const { createRemoteControl } = require('./rcmain')
const { createPortShare } = require('./portmain')
const { createGameMain } = require('./gamemain')
const { createRecoveryMain } = require('./recoverymain')
const { createConsent } = require('./consentwin')
const { PathGrants } = require('./pathgrant')
const { markFromInternet } = require('../core/motw')
const { trayHostAvailable, createTray } = require('./tray')
const ptt = require('./ptt')
const { loadNetwork } = require('../core/network')
const { SERVER_NAME, LIMITS } = require('../core/constants')
const { fetchPreview, extractUrl } = require('../core/linkpreview')

const ROOT = path.join(__dirname, '..', '..')
const RENDERER = path.join(__dirname, '..', 'renderer')
const IS_WIN = process.platform === 'win32'
const IS_LINUX = process.platform === 'linux'
const IS_WAYLAND = IS_LINUX && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY)
const PROFILE = process.env.HUMBLECHAT_PROFILE // solo para pruebas: varias instancias en una máquina

// ───────────── Ajustes de Chromium (antes de "ready") ─────────────
if (PROFILE) app.setPath('userData', path.resolve(PROFILE))
const enable = []
const disable = ['WebRtcHideLocalIpsWithMdns'] // candidatos ICE con IP local real: mejor en LAN
if (IS_LINUX) {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto') // Wayland nativo si hay
  enable.push('WebRTCPipeWireCapturer') // compartir pantalla en Wayland vía portal
}
app.commandLine.appendSwitch('enable-features', enable.join(','))
app.commandLine.appendSwitch('disable-features', disable.join(','))
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
if (process.env.HUMBLECHAT_FAKE_MEDIA) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
}
if (process.env.HUMBLECHAT_FAKE_UI) app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
if (process.env.HUMBLECHAT_FAKE_AUDIO_FILE) app.commandLine.appendSwitch('use-file-for-fake-audio-capture', process.env.HUMBLECHAT_FAKE_AUDIO_FILE)
if (process.env.HUMBLECHAT_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox') // contenedores como root

protocol.registerSchemesAsPrivileged([
  { scheme: 'humble', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

if (!PROFILE && !app.requestSingleInstanceLock()) app.quit()

app.setAppUserModelId('com.humblechat.app')

// Un error de red suelto (peer que se cae a medias) nunca debe abrir un diálogo de "crash" ni tirar la app.
process.on('uncaughtException', (e) => console.error('[humblechat] uncaughtException', e))
process.on('unhandledRejection', (e) => console.error('[humblechat] unhandledRejection', e))

let win = null
let node = null
let music = null // reproductor de «Escuchar juntos» (ventana oculta y aislada)
let rc = null // control remoto de pantalla (ver rcmain.js)
let consent = null // ventana de confirmación de Pchat (ver consentwin.js): compartir un puerto, entregar una parte de recuperación
let ports = null // puertos compartidos con la sala (ver portmain.js y core/portshare.js)
let games = null // servidores de juego integrados (ver gamemain.js y core/gamehost.js)
let recoveryMain = null // recuperar la cuenta con amigos (ver recoverymain.js y core/recoverymgr.js)
let overlay = null // superposición de «quién habla» sobre otras ventanas (ver overlay.js)
const screenMeta = new Map() // id de fuente de pantalla -> { displayId } (para saber qué monitor se comparte)
const RELEASES_URL = (() => { // página de descargas del proyecto, para el aviso de invitar a un amigo
  const m = /github\.com[/:]([^/]+\/[^/.]+)/.exec(require('../../package.json').repository?.url || '')
  return m ? `https://github.com/${m[1]}/releases/latest` : null
})()
let tunnels = null
let rendererReady = false
let quitting = false
let pendingScreenId = null
let pendingAudio = false
let pendingScreenAt = 0 // cuándo eligió la persona esa pantalla (vale 30 s)
const issuedScreens = new Map() // id de pantalla/ventana que el selector ofreció -> hasta cuándo se puede elegir (2 min)
const pathGrants = new PathGrants() // rutas que la persona acaba de elegir para el envío directo
let settings = null
let updates = null
let gateMode = false // la versión es obsoleta: sin red, sin bandeja; cerrar la ventana cierra la aplicación
let tray = null
let trayOk = false
let trayNoticeShown = false
let currentKey = null
const START_HIDDEN = process.argv.includes('--hidden') || !!process.env.HUMBLECHAT_HIDDEN

// getSources a veces devuelve una lista vacía de forma transitoria (equipos lentos, primer fotograma tardío).
// En Wayland cada llamada abre el diálogo del portal del sistema: nunca se reintenta (si cancelas, cancelas).
async function getSources(opts, tries = IS_WAYLAND ? 1 : 5) {
  for (let i = 0; i < tries; i++) {
    const sources = await desktopCapturer.getSources(opts)
    if (sources.length) return sources
  }
  return []
}

const send = (type, data) => {
  if (rendererReady && win && !win.isDestroyed()) win.webContents.send('hc', { type, ...data })
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json'
}

// ───────────── Salas y nodos P2P ─────────────
// Cada sala tiene su nodo (su red y su historial) y todos están conectados a la vez; la interfaz enseña la activa.
const userKeyFile = () => path.join(app.getPath('userData'), 'group.key')
let rooms = null // RoomStore: lista de salas (rooms.json)
let storage = null // presupuesto de espacio para fotos y archivos (storage.js)
let vault = new Vault(null) // cifrado en reposo; se abre al arrancar (ver vaultkey.js)
let vaultMode = 'ninguno'
let hub = null // RoomHub: los nodos de las salas

/**
 * Prepara la lista de salas. Con HUMBLECHAT_KEY hay una sola, fijada. Si aún no hay ninguna, se adopta la llave de antes de
 * las salas múltiples (datos del usuario > la que trae la aplicación > en desarrollo, una nueva) y su historial se queda donde
 * estaba; si no hay ninguna, se pedirá el código de sala al usuario.
 */
function openRooms() {
  const env = process.env.HUMBLECHAT_KEY ? process.env.HUMBLECHAT_KEY.trim() : null
  rooms = new RoomStore(app.getPath('userData'), { fixedKey: env, defaultName: SERVER_NAME, vault })
  if (env || rooms.list().length) return
  const found = findGroupKey({
    userDataDir: app.getPath('userData'),
    resourcesDir: app.isPackaged ? process.resourcesPath : null,
    repoRoot: app.isPackaged || process.env.HUMBLECHAT_NO_AUTOKEY ? null : ROOT // NO_AUTOKEY: solo pruebas
  })
  if (found) {
    rooms.add(found.key, { adoptLegacy: true })
    if (found.source === userKeyFile()) try { fs.rmSync(userKeyFile(), { force: true }) } catch {} // la llave ya está en rooms.json (cifrado): no queda en claro
    return
  }
  if (!app.isPackaged && !process.env.HUMBLECHAT_NO_AUTOKEY) {
    const key = generateKey()
    fs.writeFileSync(path.join(ROOT, 'group.key'), key + '\n', { mode: 0o600 })
    rooms.add(key, { adoptLegacy: true, founder: true })
  }
}

/** Al salir de una sala, su llave del formato antiguo (group.key) no debe resucitarla en el próximo arranque. */
function forgetLegacyKeyFile(key) {
  try { if (fs.readFileSync(userKeyFile(), 'utf8').trim() === key) fs.rmSync(userKeyFile(), { force: true }) } catch {}
}

let network = null

function readNetwork() {
  network = loadNetwork({
    userDataDir: app.getPath('userData'),
    resourcesDir: app.isPackaged ? process.resourcesPath : null,
    repoRoot: app.isPackaged ? null : ROOT
  })
}

/** Solo pruebas: plazos cortos para las votaciones (HUMBLECHAT_GOV='{"cfg":{"PROBATION_MS":2000},"tickMs":300}'). */
function testGov() {
  try { return process.env.HUMBLECHAT_GOV ? JSON.parse(process.env.HUMBLECHAT_GOV) : {} } catch { return {} }
}

/** Nodo de una sala (sin arrancar). Solo la sala activa envía sus eventos a la interfaz. */
function createRoomNode(room) {
  readNetwork()
  let { bootstrap } = network
  let dhtOpts = {}
  if (process.env.HUMBLECHAT_BOOTSTRAP) { // solo pruebas: DHT local en vez de la pública
    bootstrap = [process.env.HUMBLECHAT_BOOTSTRAP]
    dhtOpts = { host: process.env.HUMBLECHAT_DHT_HOST || '127.0.0.1' } // DHT_HOST: pruebas con espacios de red (NAT simulado)
  }
  const n = new ChatNode({
    dir: rooms.dirOf(room), identityDir: rooms.identityDir, groupKey: room.key, bootstrap, dhtOpts, appVersion: app.getVersion(),
    oldKeys: room.oldKeys || [], epoch: room.epoch || 0, founder: !!room.founder, joining: room.joining === true,
    gov: testGov(), vault
  })
  n.xfer.dir = () => process.env.HUMBLECHAT_DOWNLOADS || app.getPath('downloads') // el envío directo se guarda en la carpeta de descargas
  n.on('xfer', (ev) => send('xfer', { ev: { ...ev, room: room.id, peerName: n.store.names.get(ev.peer)?.name || n.peers.get(ev.peer)?.name || 'Amigo ' + String(ev.peer).slice(0, 4) } }))
  n.blobPolicy = () => !storage?.over // sin espacio, no se bajan adjuntos solos
  const active = () => hub?.node === n
  // Los eventos se agrupan en lotes de 40 ms: al sincronizar un historial largo no se satura la interfaz.
  let batch = []
  n.on('event', (ev) => {
    if (!active()) return
    batch.push(ev)
    if (batch.length === 1) setTimeout(flushEvents, 40)
  })
  function flushEvents() {
    const list = batch
    batch = []
    if (!active()) return
    const evs = []
    const touched = new Set() // mensajes cuya edición/reacciones/fijado/vista previa han cambiado
    let channelsChanged = false
    for (const ev of list) {
      if (ev.t === 'msg') evs.push(n.store.decorate(ev))
      else if (ev.t === 'dm') { const d = n.openDm(ev); if (d) evs.push(d) } // solo los que son para nosotros, ya descifrados
      else if (ev.t === 'edit' || ev.t === 'react' || ev.t === 'pin' || ev.t === 'emb') touched.add(ev.x)
      else if (ev.t === 'chan') channelsChanged = true
      else evs.push(ev)
    }
    if (channelsChanged) send('channels', { channels: n.store.channels() })
    const fresh = new Set(evs.filter((e) => e.t === 'msg').map((e) => `${e.a}:${e.n}`))
    const updates = [...touched].filter((id) => !fresh.has(id)).map((id) => n.store.message(id)).filter(Boolean)
    send('events', { evs, updates })
  }
  n.on('typing', (id, ch) => active() && send('typing', { id, ch }))
  n.on('members', (members) => active() && send('members', { members }))
  n.on('status', (status) => active() && send('status', { status }))
  n.on('signal', (from, data) => active() && send('signal', { from, data }))
  // Control remoto de pantalla: llega por la conexión directa con la clave de quien lo manda (no se fía de nada del mensaje)
  n.on('rc', (from, d) => rc?.onNodeMessage(n, room, from, d))
  n.on('peer-left', (id) => rc?.peerGone(room, id))
  // Puertos compartidos: el diálogo de confirmación es el NATIVO del sistema (portmain.js); sin él no se comparte nada
  ports?.attach(n, room)
  recoveryMain?.attach(n, room) // la copia de la cuenta que guardan tus amigos y la que guardas tú de ellos
  n.on('ports', (ev) => {
    if (ev.kind === 'offer') { const g = gameByPort(ev.hint, ev.proto); if (g) ev = { ...ev, game: g.name } } // «Ana ha abierto su servidor de Terraria» en vez de «comparte un puerto»
    if (active()) send('ports', { ev: { ...ev, room: room.id } })
    else if (ev.kind === 'change') send('ports', { ev: { kind: 'other', room: room.id } }) // algo cambió en otra sala: el resumen se refresca
  })
  // Votaciones: la llave de la sala cambia por épocas (al echar a alguien o renovarla); se guarda aquí para el próximo arranque
  n.on('rekey', ({ key, oldKeys, epoch }) => {
    rooms.setKey(room.id, { key, oldKeys, epoch })
    if (active()) currentKey = key
    send('rooms', roomsPayload())
  })
  n.on('gov', (view) => active() && send('gov', { view }))
  n.on('gov-notice', (items) => active() && send('gov-notice', { items }))
  n.on('expelled', (info) => active() && send('expelled', info))
  return n
}

function openHub() {
  recoveryMain = createRecoveryMain({
    electron: require('electron'), consent, getWin: () => win, getRooms: () => rooms, getIdentityDir: () => rooms.identityDir, getVault: () => vault,
    getNode: (id) => hub?.entry(id)?.node ?? null, getActive: () => node, getActiveRoomId: () => hub?.room?.id ?? null,
    startAll: () => hub.startAll(), send, log: (m) => console.log('[humblechat]', m), getSetting: (k) => settings?.get(k), setSettings: (p) => settings?.set(p),
    netOpts: () => { // la misma red que usan los nodos (la DHT pública, o la local de las pruebas)
      readNetwork()
      if (process.env.HUMBLECHAT_BOOTSTRAP) return { bootstrap: [process.env.HUMBLECHAT_BOOTSTRAP], dhtOpts: { host: process.env.HUMBLECHAT_DHT_HOST || '127.0.0.1' } }
      return { bootstrap: network.bootstrap, dhtOpts: {} }
    }
  })
  recoveryMain.start()
  hub = new RoomHub({
    store: rooms,
    createNode: createRoomNode,
    createTunnels: (n) => new UdpTunnels(n),
    onActivate: (entry) => {
      node = entry?.node ?? null
      tunnels = entry?.tunnels ?? null
      currentKey = entry?.room.key ?? null
      if (process.env.HUMBLECHAT_NET_DEBUG) globalThis.__hcNode = node // solo diagnóstico de pruebas (test/lib.js lo lee con app.evaluate)
    },
    onChange: () => { send('rooms', roomsPayload()); recoveryMain?.roomsChanged() }
  })
}

const roomsPayload = () => ({ rooms: hub ? hub.list() : [], locked: !!rooms?.locked })

/** Tras cambiar de sala se recarga la interfaz: lo que enseña sale entero del nodo de la sala activa. */
function reloadUi() {
  rendererReady = false
  if (win && !win.isDestroyed()) win.loadURL(`humble://app/${hub?.node ? 'index' : 'setup'}.html?platform=${process.platform}`)
}

/** Vista previa del primer enlace de un mensaje propio: se pide desde aquí (nunca desde los demás) y se reparte firmada. */
async function previewFor(ev) {
  const url = extractUrl(ev.text)
  if (!url) return
  try {
    const meta = await fetchPreview(url, process.env.HUMBLECHAT_TEST_PREVIEW ? { allowPrivate: true } : {})
    if (meta && node) node.embed(`${ev.a}:${ev.n}`, meta)
  } catch {}
}

// ───────────── Ventana ─────────────
function isOurs(url) { return typeof url === 'string' && url.startsWith('humble://app/') }

// Tamaño y posición de la ventana: se recuerdan entre sesiones.
const boundsFile = () => path.join(app.getPath('userData'), 'window.json')
function loadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'))
    const { screen } = require('electron')
    const visible = screen.getAllDisplays().some((d) => b.x >= d.bounds.x - 50 && b.y >= d.bounds.y - 50 && b.x < d.bounds.x + d.bounds.width - 100 && b.y < d.bounds.y + d.bounds.height - 100)
    return { width: b.width, height: b.height, ...(visible ? { x: b.x, y: b.y } : {}), maximized: !!b.maximized }
  } catch { return {} }
}
function saveBounds() {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  try { fs.writeFileSync(boundsFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })) } catch {}
}

let forceClose = false

function createWindow(page = 'index') {
  const saved = process.env.HUMBLECHAT_W ? {} : loadBounds()
  win = new BrowserWindow({
    width: Number(process.env.HUMBLECHAT_W) || saved.width || 1280,
    height: Number(process.env.HUMBLECHAT_H) || saved.height || 800,
    ...(saved.x !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 940,
    minHeight: 560,
    show: false,
    title: SERVER_NAME,
    backgroundColor: '#313338',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    ...(IS_WIN ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#1e1f22', symbolColor: '#b5bac1', height: 32 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false // la voz no debe degradarse al minimizar
    }
  })
  win.once('ready-to-show', () => {
    if (saved.maximized) win.maximize()
    if (process.env.HUMBLECHAT_HIDDEN) return
    if (!(START_HIDDEN && tray)) win.show()
  })
  let boundsTimer = null
  for (const evt of ['resize', 'move']) win.on(evt, () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(saveBounds, 600) })
  // Cerrar la ventana: con bandeja disponible la aplicación sigue abierta (y la llamada, si la hay);
  // sin ella, si estás en una llamada se pregunta antes de cortarla.
  win.on('close', (e) => {
    saveBounds()
    if (forceClose || quitting) return
    if (tray && settings.get('tray') && !gateMode) {
      e.preventDefault()
      win.hide()
      if (!trayNoticeShown && Notification.isSupported()) {
        trayNoticeShown = true
        new Notification({ title: 'Pchat sigue abierto', body: 'Está en la bandeja del sistema. Pulsa su icono para abrirlo; el menú tiene «Salir».' }).show()
      }
      return
    }
    if (!node?.voice) return
    e.preventDefault()
    dialog.showMessageBox(win, {
      type: 'question', buttons: ['Salir y colgar', 'Quedarme en la llamada'], defaultId: 1, cancelId: 1,
      title: 'Estás en una llamada', message: 'Estás en una llamada de voz.', detail: 'Si cierras Pchat, saldrás de la llamada.'
    }).then((r) => { if (r.response === 0) { forceClose = true; win?.close() } })
  })

  const wc = win.webContents
  wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
  wc.on('will-navigate', (e, url) => { if (!isOurs(url)) { e.preventDefault(); openExternal(url) } })
  if (!app.isPackaged || process.env.HUMBLECHAT_DEBUG) {
    wc.on('before-input-event', (_e, input) => {
      if (input.type !== 'keyDown') return
      if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) wc.toggleDevTools()
      if (input.control && input.key.toLowerCase() === 'r') wc.reload()
    })
  }
  wc.on('did-start-loading', () => { rendererReady = false; music?.close(); rc?.stopAll('call') }) // al recargar la interfaz se acaba la llamada, y con ella la música y el control remoto
  wc.on('render-process-gone', () => rc?.stopAll('call'))
  for (const evt of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) win.on(evt, () => overlay?.refresh()) // la superposición solo se ve con Pchat detrás
  win.on('closed', () => { overlay?.close(); music?.close() }) // sin esto, la ventana oculta del reproductor impediría que la aplicación se cierre
  win.loadURL(`humble://app/${page}.html?platform=${process.platform}`)
}

function openExternal(url) {
  try {
    const u = new URL(url)
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.toString())
  } catch {}
}

// ───────────── Protocolo humble:// (interfaz y adjuntos) ─────────────
function registerProtocol() {
  protocol.handle('humble', async (req) => {
    const url = new URL(req.url)
    try {
      if (url.host === 'app') {
        const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
        const file = path.normalize(path.join(RENDERER, rel))
        if (!file.startsWith(RENDERER + path.sep)) return new Response('forbidden', { status: 403 })
        const body = await fs.promises.readFile(file)
        return new Response(body, { headers: { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' } })
      }
      if (url.host === 'blob') {
        const hash = url.pathname.slice(1)
        const mime = /^image\/[a-z0-9.+-]+$/.test(url.searchParams.get('m') || '') ? url.searchParams.get('m') : 'application/octet-stream'
        if (!/^[0-9a-f]{64}$/.test(hash)) return new Response('bad', { status: 400 })
        await node.whenBlob(hash, 25000)
        const body = node.blobs.read(hash) // se descifra al servirlo; nada en claro en disco
        node.blobs.touch(hash) // «usado ahora»: lo que más se abre es lo último que se libera
        return new Response(body, { headers: { 'content-type': mime, 'cache-control': 'no-store' } }) // y sin caché en disco del navegador
      }
    } catch {
      return new Response('not found', { status: 404 })
    }
    return new Response('not found', { status: 404 })
  })
}

// ───────────── Permisos y captura de pantalla ─────────────
function setupSession() {
  const ses = session.defaultSession
  const allowed = new Set(['media', 'display-capture', 'notifications', 'clipboard-sanitized-write', 'fullscreen'])
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => cb(allowed.has(permission) && isOurs(details.requestingUrl)))
  ses.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && String(origin).startsWith('humble://app'))
  ses.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      // X11/Windows: el selector ya nos dio el id; no hace falta volver a listar (es lo lento y lo intermitente).
      if (pendingScreenId) {
        const id = pendingScreenId
        const fresh = Date.now() - pendingScreenAt < 30000 // la elección vale 30 s
        const audio = pendingAudio && IS_WIN // audio del sistema: solo Windows, opcional y experimental (puede incluir las voces de la llamada)
        pendingScreenId = null
        pendingAudio = false
        if (!fresh) return callback(null)
        return callback({ video: { id, name: id }, ...(audio ? { audio: 'loopback' } : {}) })
      }
      // Sin una elección reciente del selector NO se captura nada (en X11 y Windows no hay otro diálogo: antes se daba la primera pantalla sin preguntar).
      if (!IS_WAYLAND) return callback(null)
      // Wayland: el portal del sistema pregunta aquí qué compartir.
      const sources = await getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
      if (!sources.length) return callback(null)
      callback({ video: sources[0] })
    } catch {
      callback(null)
    }
  }, { useSystemPicker: false })
}

// ───────────── IPC ─────────────
function setupIpc() {
  const guard = (fn) => async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !isOurs(e.senderFrame?.url)) throw new Error('origen no permitido') // solo la ventana principal, no otra página que cargue humble://app
    return fn(e, ...args)
  }
  // Rutas que la persona acaba de soltar sobre la ventana (las manda el preload; la página no puede llamar a este canal directamente)
  ipcMain.on('xfer:path', (e, p) => { if (win && !win.isDestroyed() && e.sender === win.webContents && isOurs(e.senderFrame?.url)) pathGrants.grant(p) })
  const handle = (name, fn) => ipcMain.handle(name, guard(fn))

  consent = createConsent({ electron: require('electron'), getWin: () => win, preload: path.join(__dirname, 'consent-preload.js'), log: (m) => console.log('[humblechat]', m) })
  // Control remoto de pantalla (rcmain.js). Sus canales solo los atiende la ventana principal, nunca otra página.
  rc = createRemoteControl({
    electron: require('electron'), send, getWin: () => win, getNode: () => node, getRoom: () => hub?.room,
    screenInfo: (id) => screenMeta.get(id), getSetting: (k) => settings?.get(k), log: (m) => console.log('[humblechat]', m)
  })
  const roomEntries = () => (hub ? hub.all().map((e) => ({ room: e.room, node: e.node })) : [])
  games = createGameMain({
    electron: require('electron'), consent, getWin: () => win, dataDir: app.getPath('userData'), getEntries: roomEntries, getRoomId: () => hub?.room?.id || null, send, log: (m) => console.log('[humblechat]', m)
  })
  ports = createPortShare({
    electron: require('electron'), consent, getWin: () => win, getNode: () => node, getEntries: roomEntries,
    getSetting: (k) => settings?.get(k), send, getRoomId: () => hub?.room?.id || null, managedPorts: () => games.managedPorts(), log: (m) => console.log('[humblechat]', m)
  })
  const recoveryHandle = (name, fn) => ipcMain.handle(name, async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !isOurs(e.senderFrame?.url)) throw new Error('origen no permitido')
    if (!recoveryMain) throw new Error('La recuperación aún no está disponible.')
    return fn(e, ...args)
  })
  for (const ch of ['state', 'auto', 'setup', 'revoke', 'refresh', 'accept', 'decline', 'forget', 'help', 'begin', 'status', 'confirm', 'cancel']) recoveryHandle('recovery:' + ch, (e, ...a) => recoveryMain.handlers['recovery:' + ch](e, ...a))
  ports.register((name, fn) => ipcMain.handle(name, async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !isOurs(e.senderFrame?.url)) throw new Error('origen no permitido')
    return fn(e, ...args)
  }))
  games.register((name, fn) => ipcMain.handle(name, async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !isOurs(e.senderFrame?.url)) throw new Error('origen no permitido')
    return fn(e, ...args)
  }))
  overlay = createOverlay({ electron: require('electron'), getMainWin: () => win, getSettings: () => settings.all(), supported: OVERLAY_OK, alwaysShow: !!process.env.HUMBLECHAT_OVERLAY_TEST })
  rc.register((name, fn) => ipcMain.handle(name, async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !isOurs(e.senderFrame?.url)) throw new Error('origen no permitido')
    return fn(e, ...args)
  }))

  handle('init', () => {
    rendererReady = true
    return {
      ...node.snapshot(),
      server: hub.room?.name || SERVER_NAME,
      rooms: roomsPayload().rooms,
      roomsLocked: !!rooms.locked,
      limits: { thumb: LIMITS.thumb, blob: LIMITS.blob, autoBlob: LIMITS.autoBlob, avatar: LIMITS.avatar, attachments: LIMITS.attachments, text: LIMITS.text, name: LIMITS.name, channelName: LIMITS.channelName },
      iceServers: network.iceServers,
      platform: process.env.HUMBLECHAT_FAKE_PLATFORM || process.platform, // solo pruebas: ver la barra de título de Windows
      pickerNeeded: !IS_WAYLAND, // en Wayland ya pregunta el portal del sistema
      rcClipHost: !IS_WAYLAND, // el portapapeles del control remoto como anfitrión (en Wayland una ventana sin foco no puede escribir en él)
      overlaySupported: OVERLAY_OK, // superposición de «quién habla»: Windows y X11
      settings: settings.all(),
      version: app.getVersion(),
      releasesUrl: RELEASES_URL,
      room: { id: hub.room?.id, fingerprint: fingerprint(currentKey) },
      gov: node.govView(),
      backup: backupState()
    }
  })
  handle('history', (_e, ch, opts) => {
    if (typeof ch !== 'string') return []
    return ch.startsWith('dm:') ? node.dmHistory(ch.slice(3), opts || {}) : node.history(ch, opts || {})
  })
  handle('send', (_e, m) => {
    const ev = node.send(m.ch, m.text, m.att, m.re)
    if (settings.get('linkPreviews')) previewFor(ev)
    return ev
  })
  handle('dm:send', (_e, to, text) => node.openDm(node.dm(to, text)))
  handle('around', (_e, ch, id) => (typeof ch === 'string' && typeof id === 'string' ? node.around(ch, id) : null))
  handle('pinned', (_e, ch) => node.pinned(String(ch)))
  handle('pin', (_e, id, on) => node.pin(String(id), !!on))
  handle('search', (_e, q, ch) => node.search(String(q || '').slice(0, 200), { ch: typeof ch === 'string' ? ch : null }))
  handle('channel:create', (_e, kind, name) => node.createChannel(kind === 'voice' ? 'voice' : 'text', name))
  handle('channel:rename', (_e, id, name) => node.renameChannel(String(id), name))
  handle('channel:delete', (_e, id) => node.deleteChannel(String(id)))
  // Tu nombre y tu avatar son los mismos en todas las salas: el de la activa responde, las demás se ponen al día
  const inAllRooms = (fn) => { const out = fn(node); for (const e of hub.all()) if (e.node !== node) { try { fn(e.node) } catch {} } return out }
  handle('avatar:set', (_e, data) => { const bytes = data ? Buffer.from(data) : null; return inAllRooms((n) => n.setAvatar(bytes)) })
  handle('blob:fetch', (_e, hash) => /^[0-9a-f]{64}$/.test(hash) ? node.whenBlob(hash, 10 * 60 * 1000).then(() => true) : false)
  handle('blob:progress', (_e, hash) => (/^[0-9a-f]{64}$/.test(hash) ? node.blobProgress(hash) : { done: false, got: 0, total: 0 }))
  handle('edit', (_e, id, text) => node.edit(id, text))
  handle('react', (_e, id, emoji, on) => node.react(id, emoji, on))
  handle('typing', (_e, ch) => node.typing(ch))
  handle('remove', (_e, id) => node.remove(id))
  handle('setName', (_e, name) => inAllRooms((n) => n.setName(name)))
  handle('setVoice', (_e, v) => { if (!v) { music?.close(); rc?.stopAll('call') } return node.setVoice(v) }) // colgar apaga la música y corta el control remoto
  // «Escuchar juntos»: el reproductor de YouTube vive en su propia ventana (ver musicplayer.js)
  handle('music:meta', (_e, id) => music.meta(id))
  handle('music:thumb', (_e, id) => music.thumb(id))
  handle('music:search', (_e, q) => music.search(typeof q === 'string' ? q : ''))
  handle('music:playlist', (_e, id) => music.playlist(typeof id === 'string' ? id : ''))
  handle('music:cmd', (_e, cmd) => music.command(cmd))
  handle('signal', (_e, to, data) => node.signal(to, data))
  // Túnel UDP de respaldo para WebRTC (ver udptunnel.js): solo con amigos de conexión directa
  handle('tunnel:open', async (_e, id) => (typeof id === 'string' && node?.peers.has(id) && tunnels ? tunnels.open(id) : null)) // devuelve [{ address, port }]
  handle('tunnel:close', (_e, id) => { if (typeof id === 'string') tunnels?.close(id) })
  handle('tunnel:stats', (_e, id) => (typeof id === 'string' ? tunnels?.stats(id) ?? null : null))
  handle('addBlob', (_e, { data, name, mime, w, ht, th }) => {
    if (typeof mime !== 'string' || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(mime) || mime.length > 80) mime = 'application/octet-stream'
    return node.addBlob(Buffer.from(data), { name, mime, w, ht, th })
  })
  // Envío directo de archivos grandes (core/xfer.js): se ofrece, quien acepta lo recibe en Descargas
  const HEX = /^[0-9a-f]{64}$/
  const xferOf = (id) => hub.all().map((e) => e.node.xfer).find((x) => typeof id === 'string' && x.has(id))
  handle('xfer:offer', (_e, to, file, ctx) => {
    if (!Array.isArray(to) || typeof file !== 'string' || !file) throw new Error('No se puede enviar eso.')
    if (!pathGrants.has(file)) throw new Error('Solo se puede enviar un archivo que acabas de soltar sobre la ventana. Vuelve a arrastrarlo.')
    const r = node.sendDirect({ to: to.filter((x) => HEX.test(x)), file, ch: typeof ctx?.ch === 'string' ? ctx.ch : null, dm: HEX.test(ctx?.dm) ? ctx.dm : null })
    return { id: r.id, name: r.name, size: r.size }
  })
  handle('xfer:accept', (_e, id) => xferOf(id)?.accept(id) ?? false)
  handle('xfer:reject', (_e, id) => xferOf(id)?.reject(id) ?? false)
  handle('xfer:cancel', (_e, id) => xferOf(id)?.cancel(id) ?? false)
  handle('xfer:show', (_e, file) => {
    const dir = path.resolve(process.env.HUMBLECHAT_DOWNLOADS || app.getPath('downloads'))
    if (typeof file === 'string' && path.dirname(path.resolve(file)) === dir && fs.existsSync(file)) shell.showItemInFolder(file) // solo archivos de la carpeta de descargas
  })
  handle('storage:info', () => storage.info())
  handle('storage:free', () => { const i = storage.info(); const freed = storage.sweep(Math.min(i.budget, i.used) / 2); return { freed, ...storage.info() } }) // «Liberar espacio»: baja a la mitad
  handle('saveBlob', async (_e, hash, name) => {
    if (!/^[0-9a-f]{64}$/.test(hash)) return false
    await node.whenBlob(hash, 5000)
    const r = await dialog.showSaveDialog(win, { defaultPath: String(name || 'imagen').replace(/[\\/:*?"<>|]/g, '_') })
    if (r.canceled || !r.filePath) return false
    await node.blobs.copyTo(hash, r.filePath) // la copia que eliges guardar sí queda en claro
    markFromInternet(r.filePath) // Windows: el adjunto es de otra persona; el sistema avisará al abrirlo si es ejecutable
    return true
  })
  handle('listScreens', async () => {
    const sources = await getSources({ types: ['screen', 'window'], thumbnailSize: { width: 400, height: 225 }, fetchWindowIcons: false })
    for (const s of sources) if (s.id.startsWith('screen:')) screenMeta.set(s.id, { displayId: s.display_id || '' })
    const until = Date.now() + 2 * 60 * 1000
    for (const [k, u] of issuedScreens) if (u < Date.now()) issuedScreens.delete(k)
    for (const s of sources) issuedScreens.set(s.id, until)
    return sources.map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL(), screen: s.id.startsWith('screen:') }))
  })
  handle('chooseScreen', (_e, id, audio) => {
    const ok = typeof id === 'string' && (issuedScreens.get(id) || 0) > Date.now() // solo lo que el selector acaba de ofrecer
    pendingScreenId = ok ? id : null
    pendingAudio = ok && !!audio
    pendingScreenAt = Date.now()
  })
  handle('notify', (_e, { title, body, ch }) => {
    if (!win || win.isFocused() || !Notification.isSupported()) return
    const n = new Notification({ title: String(title).slice(0, 80), body: String(body).slice(0, 200), icon: path.join(__dirname, '..', 'assets', 'icon.png') })
    n.on('click', () => { win.show(); win.focus(); send('open', { ch }) })
    n.show()
    win.flashFrame(true)
  })
  handle('diag', async () => ({
    rc: await rc.diagnose().catch(() => null), // ¿se puede ceder el control remoto de la pantalla en este equipo?
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    network: network.source === 'por defecto' ? 'públicos (DHT Hyperswarm + STUN)' : 'propios (' + path.basename(network.source) + ')',
    update: updates?.lastCheck?.() ?? null,
    vault: vaultMode,
    ...node.diagnostics()
  }))
  handle('openExternal', (_e, url) => openExternal(url))
  handle('idle:get', () => osIdleSeconds({ powerMonitor, wayland: IS_WAYLAND, platform: process.platform }))

  // ── Salas ──
  const BAD_CODE = 'Ese código no es válido. Tiene que ser el que te pasó tu amigo (64 letras y números).'
  const roomOf = (id) => { const r = typeof id === 'string' ? rooms.get(id) : null; if (!r) throw new Error('Esa sala no existe.'); return r }
  handle('room:info', () => ({
    id: hub.room?.id ?? null, name: hub.room?.name ?? null,
    // el código es la llave ACTUAL (cambia cuando se echa a alguien)
    code: node ? formatCode(node.groupKey) : null, fingerprint: currentKey ? fingerprint(currentKey) : null,
    envKey: !!rooms.locked
  }))
  // ── Copia de seguridad de la cuenta (identidad, avatar y llaves de sala con una frase; ver core/backup.js) ──
  const BACKUP_EXT = 'humblebackup'
  /** Dónde guardar o leer la copia. HUMBLECHAT_BACKUP_FILE (solo pruebas) evita el diálogo del sistema. */
  const backupFile = async (kind) => {
    if (process.env.HUMBLECHAT_BACKUP_FILE) return process.env.HUMBLECHAT_BACKUP_FILE
    const parent = win && !win.isDestroyed() ? win : undefined
    const filters = [{ name: 'Copia de seguridad de Pchat', extensions: [BACKUP_EXT] }]
    if (kind === 'save') {
      const r = await dialog.showSaveDialog(parent, { title: 'Guardar la copia de seguridad', defaultPath: path.join(app.getPath('documents'), `Pchat-cuenta.${BACKUP_EXT}`), filters })
      return r.canceled ? null : r.filePath
    }
    const r = await dialog.showOpenDialog(parent, { title: 'Elegir la copia de seguridad', properties: ['openFile'], filters })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  }
  /** Lo que la interfaz necesita al arrancar: cuándo fue la última copia y si toca recordarla (una vez y sin insistir). */
  const backupState = () => {
    const at = settings.get('backupAt')
    const due = backup.reminderDue({ firstRunAt: settings.get('firstRunAt'), backupAt: at, nagAt: settings.get('backupNagAt') })
    if (due) settings.set({ backupNagAt: Date.now() })
    return { at, due }
  }
  // Exportar el historial de la sala activa (y tus mensajes directos) a una carpeta: index.html + historial.json (+ adjuntos que tengas)
  handle('export:room', async (_e, includeFiles) => {
    const n = node
    const room = hub.room
    if (!n || !room || n._pending()) throw new Error('No hay historial que exportar todavía.')
    let parent = process.env.HUMBLECHAT_EXPORT_DIR // solo pruebas: sin diálogo
    if (!parent) {
      const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, { title: 'Elegir dónde guardar el historial', properties: ['openDirectory', 'createDirectory'] })
      if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true }
      parent = r.filePaths[0]
    }
    let dir = path.join(parent, `Pchat-${safeFileName(room.name, 'sala')}-${new Date().toISOString().slice(0, 10)}`)
    for (let i = 2; fs.existsSync(dir); i++) dir = path.join(parent, `Pchat-${safeFileName(room.name, 'sala')}-${new Date().toISOString().slice(0, 10)}-${i}`)
    fs.mkdirSync(dir, { recursive: true })
    const nameOf = (id) => n.store.names.get(id)?.name || 'Amigo ' + id.slice(0, 4)
    const everything = (page) => { // los mensajes de uno en uno por páginas, del más nuevo al más viejo
      let out = []
      let before = {}
      for (let guard = 0; guard < 2000; guard++) {
        const p = page(before)
        if (!p.length) break
        out = p.concat(out)
        if (p.length < 500) break
        before = { beforeTs: p[0].ts, beforeId: `${p[0].a}:${p[0].n}` }
      }
      return out
    }
    const sections = [
      ...n.store.channels().filter((c) => c.type === 'text').map((c) => ({ title: c.name, kind: 'canal', events: everything((b) => n.history(c.id, { limit: 500, ...b })) })),
      ...[...n.store.dmPeers(n.id).keys()].map((peer) => ({ title: 'Directo con ' + nameOf(peer), kind: 'directo', events: everything((b) => n.dmHistory(peer, { limit: 500, ...b })) }))
    ]
    const rel = new Map()
    let files = 0
    if (includeFiles === true) {
      fs.mkdirSync(path.join(dir, 'adjuntos'), { recursive: true })
      for (const s of sections) for (const ev of s.events) for (const a of ev.att || []) {
        if (rel.has(a.h) || !n.blobs.has(a.h)) continue
        const name = `adjuntos/${a.h.slice(0, 8)}-${safeFileName(a.name)}`
        try { await n.blobs.copyTo(a.h, path.join(dir, name)); rel.set(a.h, name); files++ } catch {}
      }
    }
    const { html, json } = buildExport({ roomName: room.name, exportedAt: Date.now(), nameOf, sections, attRel: (a) => rel.get(a.h) || null })
    fs.writeFileSync(path.join(dir, 'index.html'), html)
    fs.writeFileSync(path.join(dir, 'historial.json'), JSON.stringify(json, null, 1))
    if (!process.env.HUMBLECHAT_EXPORT_DIR) shell.showItemInFolder(path.join(dir, 'index.html'))
    return { ok: true, dir, messages: sections.reduce((t, s) => t + s.events.length, 0), files }
  })
  handle('identity:code', (_e, peer) => safetyCode(node.id, peer))
  handle('backup:phrase', () => backup.makePhrase())
  handle('backup:save', async (_e, phrase, verified) => {
    if (typeof phrase !== 'string') throw new Error('Falta la frase.')
    const buf = backup.createBackup({ identityDir: rooms.identityDir, rooms: rooms.list(), vault, phrase, verified }) // BackupError ya trae el mensaje en claro
    const file = await backupFile('save')
    if (!file) return { ok: false, canceled: true }
    fs.writeFileSync(file, buf, { mode: 0o600 })
    const at = Date.now()
    settings.set({ backupAt: at })
    return { ok: true, at, file }
  })
  handle('backup:restore', async (_e, phrase) => {
    // Solo desde la pantalla de bienvenida (sin salas): restaurar sobre una cuenta en uso la pisaría con los nodos en marcha.
    if (rooms.locked || rooms.list().length) throw new Error('Solo se puede restaurar desde la pantalla de bienvenida: sal de todas tus salas para llegar a ella.')
    if (typeof phrase !== 'string' || !phrase.trim()) throw new Error('Escribe la frase de la copia.')
    const file = await backupFile('open')
    if (!file) return { ok: false, canceled: true }
    if (fs.statSync(file).size > 1024 * 1024) throw new Error('Ese archivo no es una copia de seguridad de Pchat.')
    const data = backup.readBackup(fs.readFileSync(file), phrase)
    const done = backup.applyBackup(data, { identityDir: rooms.identityDir, store: rooms, vault })
    settings.set({ backupAt: Date.now() })
    await hub.startAll() // arranca las salas restauradas
    // La interfaz guarda primero las marcas «verificado» de la copia y luego pide recargarse (ui:reload): si se recargara ya, se perderían
    return { ok: true, ...done, verified: data.verified }
  })
  handle('ui:reload', () => { reloadUi(); return true })
  handle('room:create', () => formatCode(generateKey())) // solo genera: el usuario lo copia y luego "entra" con rooms:add
  handle('rooms:list', () => roomsPayload())
  // entrar con un código (o con la llave que acaba de generar el propio usuario: `created`, y entonces él constituye las votaciones;
  // en una sala ajena quien entra pide ser admitido y los miembros lo votan)
  const enter = async (text, opts) => {
    opts = { ...opts, joining: !opts.founder } // con una sala ajena, quien llega no se anuncia ni acepta llamadas hasta que lo admiten (node.js _firewall)
    const key = parseCode(text)
    if (!key) throw new Error(BAD_CODE)
    await hub.add(key, opts)
    reloadUi()
    return true
  }
  handle('rooms:add', (_e, text, name, created) => enter(text, { name: typeof name === 'string' ? name : undefined, founder: created === true }))
  handle('room:join', (_e, text, created) => enter(text, { founder: created === true })) // pantalla de bienvenida: la primera sala
  handle('rooms:switch', (_e, id) => { roomOf(id); if (id !== hub.room?.id) { hub.switchTo(id); reloadUi() } return true })
  handle('rooms:rename', (_e, id, name) => hub.rename(roomOf(id).id, name))
  handle('rooms:code', (_e, id) => { const e = hub.entry(roomOf(id).id); return formatCode(e ? e.node.groupKey : roomOf(id).key) })
  handle('rooms:leave', async (_e, id, deleteData) => {
    const r = roomOf(id)
    const wasActive = hub.room?.id === id
    await hub.leave(id, { deleteData: !!deleteData })
    forgetLegacyKeyFile(r.key)
    if (wasActive) reloadUi()
    return true
  })

  // ── Votaciones de la sala (ver core/gov.js): nadie manda, todo se decide entre todos ──
  const hexId = (w) => (typeof w === 'string' && /^[0-9a-f]{64}$/.test(w) ? w : null)
  const proposalOf = (f) => ({ s: String(f?.s || ''), w: hexId(f?.w), d: Number(f?.d) || 0, x: typeof f?.x === 'string' ? f.x.slice(0, 200) : undefined })
  handle('gov:view', () => node.govView())
  handle('gov:why', (_e, f) => node.govWhy(proposalOf(f)))
  handle('gov:propose', (_e, f) => { node.propose(proposalOf(f)); return node.govView() })
  handle('gov:vote', (_e, p, y) => { node.vote(String(p), !!y); return node.govView() })
  handle('gov:delegate', (_e, w) => { node.delegate(w ? hexId(w) : null); return node.govView() })
  handle('gov:digest', () => node.govDigest())
  handle('gov:seen', () => { node.govSeen(); return true })

  // ── Preferencias de la aplicación ──
  handle('settings:set', async (_e, patch) => {
    const all = settings.set(patch)
    if ('autostart' in patch) applyAutostart(all.autostart)
    if ('tray' in patch) await applyTray()
    if (Object.keys(patch || {}).some((k) => k.startsWith('overlay'))) overlay?.refresh()
    if (patch && ('portsAccept' in patch || 'latShare' in patch || 'portsDetect' in patch)) ports?.applySettings()
    return all
  })
  handle('perf:sample', () => perfSampler.sample())
  handle('overlay:update', (_e, u) => { overlay?.update(u); return true }) // la interfaz manda quién habla; la ventana de la superposición solo lo pinta
  handle('badge', (_e, n) => setBadge(Number(n) || 0))
  handle('ptt:configure', (_e, cfg) => ptt.configure(cfg || {}))
  handle('ptt:record', () => ptt.record())
  handle('nat:check', async () => { const r = await checkNat(); return { type: r.type, text: EXPLAIN[r.type] } })

  // ── Actualizaciones ──
  handle('update:install', () => updates?.install())
  handle('update:check', () => updates?.check())
  handle('update:state', () => { rendererReady = true; return updates?.state() ?? null }) // la pantalla de bloqueo no llama a 'init'
  handle('update:recheck', () => updates?.recheck())
  handle('app:quit', () => { forceClose = true; app.quit() })
}

// ───────────── Integración con el sistema: bandeja, inicio automático, insignia ─────────────
async function applyTray() {
  const want = settings.get('tray') && trayOk
  if (want && !tray) {
    try {
      tray = createTray({ onShow: showWindow, onToggleMute: () => send('toggleMute', {}), onQuit: () => { forceClose = true; app.quit() } })
    } catch { tray = null }
  } else if (!want && tray) { tray.destroy(); tray = null }
}

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function applyAutostart(on) {
  if (!app.isPackaged) return // en desarrollo registraría el binario de Electron
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.env.APPIMAGE || process.execPath
  try {
    if (process.platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: on, path: exe, args: ['--hidden'] })
    } else if (process.platform === 'linux') {
      const dir = path.join(os.homedir(), '.config', 'autostart')
      const file = path.join(dir, 'humblechat.desktop')
      if (on) {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Pchat\nExec="${exe}" --hidden\nIcon=humblechat\nX-GNOME-Autostart-enabled=true\n`)
      } else fs.rmSync(file, { force: true })
    }
  } catch {}
}

function setBadge(n) {
  try {
    if (process.platform === 'win32' && win && !win.isDestroyed()) {
      win.setOverlayIcon(n > 0 ? nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'badge.png')) : null, n > 0 ? 'Mensajes sin leer' : '')
    } else app.setBadgeCount(n)
  } catch {}
}

// ───────────── Ciclo de vida ─────────────
app.on('second-instance', showWindow)
app.on('activate', showWindow)

app.on('before-quit', (e) => {
  overlay?.close()
  rc?.shutdown() // si alguien estaba manejando la pantalla, se suelta todo antes de salir
  ports?.shutdown()
  recoveryMain?.shutdown()
  const serversOn = !!games?.busy()
  if (quitting || (!hub?.all().length && !serversOn)) return
  e.preventDefault()
  quitting = true
  music?.dispose()
  updates?.stop()
  const done = () => app.exit(0)
  // Los servidores de juego se apagan con calma (guardan el mundo): hasta 30 s; sin ellos, la red no hace esperar más de 2,5 s
  Promise.all([hub ? hub.stopAll() : null, games ? games.shutdown() : null]).then(done, done)
  setTimeout(done, serversOn ? 35_000 : 2500).unref?.() // no te quedes colgado si la red no responde
})

app.on('will-quit', () => { try { require('electron').globalShortcut.unregisterAll() } catch {} })
app.on('window-all-closed', () => app.quit())

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  settings = createSettings(app.getPath('userData'))
  if (!settings.get('firstRunAt')) settings.set({ firstRunAt: Date.now() })
  try { // el cifrado en reposo: la clave se abre sola (llavero del sistema), sin preguntar nada
    const k = loadVaultKey({ dir: app.getPath('userData'), safeStorage })
    vault = new Vault(k.key)
    vaultMode = k.mode
  } catch (e) {
    dialog.showErrorBox('Pchat no puede abrir tus datos', e instanceof VaultLocked
      ? 'Tus datos están cifrados con una clave del llavero de este usuario del sistema y ahora no se puede abrir (¿otro usuario, o se reinició el llavero?). No se ha tocado nada.'
      : `No se pudo preparar el cifrado de tus datos: ${e.message}`)
    app.exit(1)
    return
  }
  registerProtocol()
  setupSession()
  music = createMusicPlayer({ fake: process.env.HUMBLECHAT_FAKE_MUSIC === 'watch' ? 'watch' : !!process.env.HUMBLECHAT_FAKE_MUSIC, onEvent: (evt) => send('music', { evt }) })
  setupIpc()
  updates = startUpdates({
    send,
    settings,
    onForced: () => { gateMode = true },
    stopNetwork: async () => { await hub?.stopAll() }
  })
  // Antes de tocar la red: si esta versión ya no es la última, no se arranca nada más (ni nodo, ni bandeja, ni teclas).
  const gate = await updates.gateAtStartup()
  if (gate.block) { createWindow('gate'); return }
  readNetwork()
  ptt.init(send)
  trayOk = await trayHostAvailable()
  openRooms()
  openHub()
  await hub.startAll()
  storage = createStorage({ hub, onChange: () => send('rooms', roomsPayload()) })
  storage.start()
  powerMonitor.on('suspend', () => hub.all().forEach((e) => e.node.suspend()))
  powerMonitor.on('resume', () => hub.all().forEach((e) => e.node.resume()))
  await applyTray()
  createWindow(hub.node ? 'index' : 'setup')
  applyAutostart(settings.get('autostart'))
  updates.beginPeriodic()
})
