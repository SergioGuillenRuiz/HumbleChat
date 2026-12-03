'use strict'
// Compartir un puerto con la sala — el cableado con Electron. La lógica y los límites viven en src/core/portshare.js (sin Electron);
// aquí solo se le da lo que necesita de verdad el sistema: el DIÁLOGO NATIVO de confirmación (la interfaz no puede contestarlo ni
// falsearlo: sin él no se comparte nada) y los canales que usa la ventana principal.
const { safeLabel } = require('../core/rcproto')
const { probeTcp } = require('../core/portshare')
const { tighten, LIMITS } = require('../core/portproto')
const { listening } = require('../core/portscan')
const { detectGames, withExtra } = require('../core/gamecatalog')
const { GameWatch } = require('../core/gamewatch')
const { createSampler } = require('./perfsample')

const MAX_NAMES = 8 // personas que se nombran en el diálogo; el resto, «y N más»

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {() => import('electron').BrowserWindow|null} d.getWin
 * @param {() => import('../core/node').ChatNode|null} d.getNode nodo de la sala activa
 * @param {() => Array<{room:object, node:import('../core/node').ChatNode}>} d.getEntries todas las salas
 * @param {(k:string) => any} d.getSetting
 * @param {(type:string, data:object) => void} [d.send] manda algo a la interfaz (el aviso de «he visto tu servidor»)
 * @param {() => string|null} [d.getRoomId] sala activa
 * @param {() => Promise<{supported:boolean, list:any[]}>} [d.scan] solo pruebas: qué escucha el equipo
 * @param {(m:string) => void} [d.log]
 */
function createPortShare(d) {
  const { dialog, Notification } = d.electron
  const env = d.env || process.env
  const log = d.log || (() => {})

  // Carga del equipo (0..100) para la recomendación de quién aloja: se mide cada 5 s y solo sale (como un número) si la persona lo permite
  let lastLoad = null
  const sampler = createSampler()
  const loadTimer = setInterval(() => { try { const c = sampler.sample().cpu; lastLoad = c === null ? null : Math.round(c * 100) } catch { lastLoad = null } }, 5000)
  loadTimer.unref?.()

  // ───────────── Servidores de juego que ya tienes abiertos ─────────────
  // Se mira qué escucha el equipo (solo mirar: nada sale de aquí) y se reconocen los juegos conocidos por su puerto, para ofrecer
  // compartirlos con un clic. Compartir sigue exigiendo el diálogo nativo de siempre.
  let catalog = withExtra(null)
  try { if (env.HUMBLECHAT_GAMES_EXTRA) catalog = withExtra(JSON.parse(env.HUMBLECHAT_GAMES_EXTRA)) } catch {}
  const scan = d.scan || listening
  async function detect() {
    const { supported, list } = await scan()
    const node = d.getNode()
    const mine = new Set(node ? node.ports.snapshot().shares.map((s) => `${s.proto}:${s.port}`) : [])
    const games = detectGames(list, catalog).map((g) => ({ ...g, shared: g.protos.every((p) => mine.has(`${p}:${g.port}`)) }))
    return { supported, games }
  }
  const watch = new GameWatch({
    detect,
    onFound: (g) => { if (d.getNode() && d.getSetting('portsDetect') !== false) d.send?.('ports', { ev: { kind: 'detected', game: g, room: d.getRoomId?.() || null } }) }
  })
  const watchTimer = d.send ? setInterval(() => { if (d.getSetting('portsDetect') !== false && d.getNode()) watch.tick() }, Number(env.HUMBLECHAT_GAMES_POLL_MS) > 0 ? Number(env.HUMBLECHAT_GAMES_POLL_MS) : 6000) : null
  watchTimer?.unref?.()

  const protoText = (protos) => (protos.length === 2 ? 'TCP y UDP' : protos[0].toUpperCase())

  /** El diálogo del sistema. Devuelve true solo si la persona aceptó (y marcó la casilla si el puerto es delicado). */
  async function confirm(info, roomName) {
    const win = d.getWin()
    const parent = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : undefined
    const names = info.people.map((p) => safeLabel(p.name))
    const who = info.all
      ? 'TODA la sala: todos los miembros de «' + safeLabel(roomName, 40) + '», los de ahora y los que entren más tarde'
      : names.slice(0, MAX_NAMES).join(', ') + (names.length > MAX_NAMES ? ` y ${names.length - MAX_NAMES} más` : '')
    try { if (Notification.isSupported()) new Notification({ title: 'Compartir un puerto', body: 'Pchat necesita tu confirmación para compartir un puerto.' }).show() } catch {}
    try { win?.flashFrame(true) } catch {}
    const r = await dialog.showMessageBox(parent, {
      type: 'warning', noLink: true, title: 'Compartir un puerto de tu equipo',
      buttons: ['Compartir', 'Cancelar'], defaultId: 1, cancelId: 1,
      ...(info.sensitive ? { checkboxLabel: 'Entiendo el riesgo y quiero compartirlo igualmente', checkboxChecked: false } : {}),
      message: `¿Compartir el puerto ${info.port} (${protoText(info.protos)}) de este equipo?`,
      detail: `Nombre: ${safeLabel(info.name, 40)}\nCon: ${who}\n\n` +
        'Si aceptas, esas personas podrán conectarse a lo que haya funcionando en ese puerto de tu equipo (por ejemplo, un servidor de juego) a través de la conexión cifrada de Pchat. Nadie verá tu dirección IP.\n\n' +
        '• Para el programa que escucha en ese puerto, quien se conecte llegará como si estuviera sentado en tu propio equipo: algunos programas dan permisos especiales a las conexiones locales.\n' +
        '• Solo se comparte ESE puerto: ningún otro, ni tus archivos, ni tu pantalla.\n' +
        '• Te avisaremos cada vez que alguien se conecte, y puedes cortarlo cuando quieras con «Dejar de compartir».\n' +
        '• Dura hasta que lo cortes o cierres Pchat: al volver a abrirlo no se comparte nada.\n' +
        (info.sensitive ? `\n⚠ ${info.sensitive}.\nSi no sabes lo que haces, no lo compartas.\n` : '') +
        '\nComparte solo con gente de tu confianza. Si dudas, cancela.'
    })
    try { win?.flashFrame(false) } catch {}
    if (r.response !== 0) return false
    return info.sensitive ? r.checkboxChecked === true : true
  }

  /** Prepara el nodo de una sala: su diálogo, sus ajustes y sus límites (los de las pruebas solo pueden ACORTAR plazos). */
  function attach(node, room) {
    node.ports.consent = (info) => confirm(info, room.name)
    node.ports.acceptOffers = d.getSetting('portsAccept') !== false
    node.lat.share = d.getSetting('latShare') !== false
    node.lat.load = () => lastLoad
    if (env.HUMBLECHAT_PORTS_LIMITS) {
      try { node.ports.limits = tighten(LIMITS, JSON.parse(env.HUMBLECHAT_PORTS_LIMITS)) } catch {}
    }
  }

  /** Un ajuste cambió en caliente. */
  function applySettings() {
    const accept = d.getSetting('portsAccept') !== false
    const share = d.getSetting('latShare') !== false
    for (const { node } of d.getEntries()) { node.ports.acceptOffers = accept; node.lat.share = share }
  }

  /** Lo que enseña la interfaz: la sala activa y un resumen de las demás (para que no se olvide algo compartido en otra sala). */
  function state() {
    const node = d.getNode()
    const entries = d.getEntries()
    const others = entries.filter((e) => e.node !== node).map((e) => {
      const s = e.node.ports.snapshot()
      return { room: e.room.name, shares: s.shares.length, uses: s.offers.filter((o) => o.use).length }
    }).filter((o) => o.shares || o.uses)
    const snap = node ? node.ports.snapshot() : { accept: true, shares: [], offers: [] }
    // cada oferta lleva, si es de un juego conocido, cómo conectarse (para enseñarlo al usar la oferta)
    const offers = snap.offers.map((o) => { const g = catalog.find((x) => x.port === o.hint && x.protos.includes(o.proto)); return g?.tip ? { ...o, tip: g.tip } : o })
    return { ...snap, offers, others }
  }

  const port = (v) => (typeof v === 'number' && Number.isInteger(v) ? v : NaN)
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
  const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length === 64).slice(0, 64) : [])

  function register(handle) {
    const node = () => { const n = d.getNode(); if (!n) throw new Error('No hay ninguna sala abierta.'); return n }
    handle('ports:state', () => state())
    handle('ports:create', async (_e, o) => {
      if (!o || typeof o !== 'object') throw new Error('Datos no válidos.')
      const made = await node().ports.create({
        port: port(o.port), name: text(o.name, 80), protos: Array.isArray(o.protos) ? o.protos.filter((p) => typeof p === 'string').slice(0, 2) : ['tcp'],
        all: o.all === true, allow: ids(o.allow)
      })
      log(`ports: compartido el puerto ${made[0].port} (${made.map((m) => m.proto).join('+')}) con ${o.all === true ? 'toda la sala' : made[0].allow.length + ' persona(s)'}`)
      return made
    })
    handle('ports:stop', (_e, id) => (typeof id === 'string' ? node().ports.stopShare(id) : false))
    handle('ports:use', async (_e, hostId, id, p) => {
      if (typeof hostId !== 'string' || typeof id !== 'string') throw new Error('Datos no válidos.')
      return node().ports.use(hostId, id, { port: Number.isInteger(p) ? p : 0 })
    })
    handle('ports:stopUse', (_e, hostId, id) => (typeof hostId === 'string' && typeof id === 'string' ? node().ports.stopUse(hostId, id) : false))
    handle('ports:lat', () => node().lat.view())
    handle('ports:detect', () => detect())
    handle('ports:probe', (_e, p) => (Number.isInteger(p) && p >= 1 && p <= 65535 ? probeTcp(p) : false))
  }

  return { attach, applySettings, state, register, confirm, detect, watch, shutdown: () => { clearInterval(loadTimer); clearInterval(watchTimer) } }
}

module.exports = { createPortShare }
