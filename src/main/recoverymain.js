'use strict'
// Recuperar la cuenta con amigos — el cableado con Electron. La lógica y los límites viven en src/core/recoverymgr.js y recoverysession.js
// (sin Electron); aquí solo se les da lo que el sistema tiene que poner: el DIÁLOGO NATIVO con el que un amigo entrega su parte (la
// interfaz no puede contestarlo ni falsearlo; sin él no se entrega nada), la sesión del equipo nuevo en la pantalla de bienvenida y los
// enganches con los nodos de las salas.
const { safeLabel } = require('../core/rcproto')
const { Recovery } = require('../core/recoverymgr')
const { RecoverySession } = require('../core/recoverysession')
const backup = require('../core/backup')

const REFRESH_FIRST_MS = 30_000
const REFRESH_EVERY_MS = 30 * 60_000

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {() => import('electron').BrowserWindow|null} d.getWin
 * @param {() => any} d.getRooms RoomStore
 * @param {() => string} d.getIdentityDir
 * @param {() => import('../core/vault').Vault} d.getVault
 * @param {(roomId:string) => import('../core/node').ChatNode|null} d.getNode
 * @param {() => import('../core/node').ChatNode|null} d.getActive nodo de la sala activa
 * @param {() => string|null} d.getActiveRoomId
 * @param {() => Promise<void>} d.startAll arranca las salas restauradas
 * @param {() => {bootstrap?:string[], dhtOpts:object}} d.netOpts
 * @param {(type:string, data:object) => void} d.send
 * @param {(m:string) => void} [d.log]
 */
function createRecoveryMain(d) {
  const { dialog } = d.electron
  const env = d.env || process.env
  const log = d.log || (() => {})
  const rooms = d.getRooms()
  const mgr = new Recovery({ dir: d.getIdentityDir(), identityDir: d.getIdentityDir(), vault: d.getVault(), getRooms: () => rooms.list(), getNode: d.getNode, getAnyNode: () => d.getActive() })
  let timers = []

  // ───────────── Diálogo nativo: entregar mi parte ─────────────
  mgr.confirmHelp = async (info) => {
    const win = d.getWin()
    const parent = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : undefined
    const who = safeLabel(info.ownerName)
    try { win?.flashFrame(true) } catch {}
    const r = await dialog.showMessageBox(parent, {
      type: 'warning', noLink: true, title: 'Ayudar a recuperar una cuenta',
      buttons: ['Entregar mi parte', 'Cancelar'], defaultId: 1, cancelId: 1,
      checkboxLabel: `He hablado con ${who} por otro medio (una llamada, en persona) y estoy seguro de que es esa persona de verdad`, checkboxChecked: false,
      message: `¿Ayudar a ${who} a recuperar su cuenta?`,
      detail: `Alguien, desde un equipo nuevo, pide recuperar la cuenta de ${who}, y tú guardas una de las partes (hacen falta ${info.t} de ${info.n} amigos).\n\n` +
        `Código de la persona: ${info.short}\n\n` +
        `• ANTES de aceptar, asegúrate de que de verdad es ${who}: llámale o habla con esa persona en persona. Quien se hiciera pasar por ella y convenciera a suficientes amigos se quedaría con su cuenta y con sus salas.\n` +
        '• Tu parte, por sí sola, no da acceso a nada.\n' +
        (info.inRoom ? `• Se avisará en la sala, para que ${who} lo vea si todavía tiene su equipo.\n` : '• OJO: no tienes conectada la sala de esa persona, así que no se podrá avisar en ella.\n') +
        '• Tu equipo se conectará directamente con el equipo nuevo: quien lo use verá tu dirección IP.\n\n' +
        'Si dudas, cancela.'
    })
    try { win?.flashFrame(false) } catch {}
    return r.response === 0 && r.checkboxChecked === true
  }

  // ───────────── Enganches con los nodos de las salas ─────────────
  function attach(node, room) {
    const ctx = { node, room: room.id }
    node.on('rcv', (from, m) => mgr.onMessage(ctx, from, m))
    node.on('peer-joined', (id) => mgr.peerJoined(ctx, id))
    node.on('rekey', () => setTimeout(() => { try { mgr.refresh() } catch (e) { log('recuperación: ' + e.message) } }, 5000).unref?.()) // cambió una llave de sala: la copia que guardan los amigos tiene que cambiar
  }

  mgr.on('offer', (o) => d.send('recovery', { kind: 'offer', ...o }))
  mgr.on('helped', (o) => d.send('recovery', { kind: 'helped', ...o }))
  mgr.on('removed', (o) => d.send('recovery', { kind: 'removed', ...o }))
  mgr.on('ready', () => d.send('recovery', { kind: 'ready' }))
  mgr.on('change', () => d.send('recovery', { kind: 'change' }))

  function start() {
    timers.push(setTimeout(() => { try { mgr.refresh() } catch (e) { log('recuperación: ' + e.message) } }, REFRESH_FIRST_MS))
    timers.push(setInterval(() => { try { mgr.refresh(); mgr.sweep() } catch (e) { log('recuperación: ' + e.message) } }, REFRESH_EVERY_MS))
    for (const t of timers) t.unref?.()
  }

  /** Cambió la lista de salas (entrar o salir de una): lo que lleva la copia puede haber cambiado. */
  let dirty = null
  function roomsChanged() { clearTimeout(dirty); dirty = setTimeout(() => { try { mgr.refresh() } catch {} }, 20_000); dirty.unref?.() }

  // ───────────── El equipo NUEVO (pantalla de bienvenida) ─────────────
  let session = null
  let status = { state: 'idle' }
  let pendingResult = null // la cuenta ya abierta con las partes, a la espera de que la persona confirme que es la suya
  let pendingTimer = null
  const drop = () => { pendingResult = null; clearTimeout(pendingTimer) }

  async function begin() {
    if (rooms.locked || rooms.list().length) throw new Error('Solo se puede recuperar desde la pantalla de bienvenida: sal de todas tus salas para llegar a ella.')
    await cancel()
    const { bootstrap, dhtOpts } = d.netOpts()
    let limits
    try { limits = env.HUMBLECHAT_RECOVERY_LIMITS ? JSON.parse(env.HUMBLECHAT_RECOVERY_LIMITS) : undefined } catch { limits = undefined } // solo pruebas: plazos MÁS cortos
    const s = new RecoverySession({ bootstrap, dhtOpts, limits })
    session = s
    status = { state: 'starting', code: null, progress: [], helpers: [] }
    s.on('progress', (p) => { if (session === s) status = { ...status, progress: p.progress, helpers: p.helpers } })
    s.on('closed', (why) => { if (session === s && status.state === 'listening') status = { ...status, state: why === 'timeout' ? 'expired' : 'closed' } })
    s.on('done', (r) => {
      // Todavía NO se aplica: quien conociera el código podría haber mandado una cuenta suya con partes consistentes. La persona ve
      // de quién es y cuántas salas trae y confirma que es la suya (o la descarta).
      if (session !== s) return
      pendingResult = r
      clearTimeout(pendingTimer)
      pendingTimer = setTimeout(() => { if (status.state === 'confirm') { drop(); status = { state: 'expired' } } }, 10 * 60_000)
      pendingTimer.unref?.()
      status = { ...status, state: 'confirm', name: r.data.identity.name, rooms: r.data.rooms.length, roomNames: r.data.rooms.map((x) => String(x.name || '').slice(0, 60)).slice(0, 12) }
    })
    try {
      const code = await s.start()
      status = { ...status, state: 'listening', code }
      return { code }
    } catch (e) { status = { state: 'error', error: String(e?.message || e) }; session = null; throw e }
  }

  /** La persona confirma que la cuenta recuperada es la suya: ahora sí se pone en este equipo. */
  async function confirm() {
    const r = pendingResult
    if (!r || status.state !== 'confirm') throw new Error('No hay ninguna cuenta recuperada pendiente de confirmar.')
    drop()
    status = { ...status, state: 'applying' }
    try {
      const done = backup.applyBackup(r.data, { identityDir: d.getIdentityDir(), store: rooms, vault: d.getVault() })
      mgr.adopt(r.set) // el reparto de antes ya no sirve de nada: se retirará cuando el dueño prepare uno nuevo
      await d.startAll() // arranca las salas recuperadas
      status = { ...status, state: 'done', name: done.name, rooms: done.rooms, verified: r.data.verified }
      log(`recuperación: cuenta de «${done.name}» recuperada con ${r.from.length} partes (${done.rooms} sala(s))`)
    } catch (e) { status = { ...status, state: 'error', error: String(e?.message || e) } }
    return true
  }

  async function cancel() {
    const s = session
    session = null
    drop() // descartar lo recuperado: no se guarda nada
    if (s) await s.stop('cancel').catch(() => {})
    if (status.state !== 'done') status = { state: 'idle' }
    return true
  }

  // ───────────── Lo que se puede pedir desde la interfaz ─────────────
  const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  const set = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)

  const handlers = {}
  function register(handle0) {
    const handle = (name, fn) => { handlers[name] = fn; handle0?.(name, fn) }
    handle('recovery:state', () => ({ owner: mgr.ownerView(), custody: mgr.custodyView(), session: sessionView() }))
    handle('recovery:setup', async (_e, o) => {
      const roomId = d.getActiveRoomId()
      if (!roomId || !o || typeof o !== 'object') throw new Error('No hay ninguna sala abierta.')
      return mgr.setup({ room: roomId, custodians: Array.isArray(o.custodians) ? o.custodians.filter(hex).slice(0, 8) : [], t: Number.isInteger(o.t) ? o.t : undefined, verified: o.verified && typeof o.verified === 'object' ? o.verified : {} })
    })
    handle('recovery:revoke', () => mgr.revoke())
    handle('recovery:refresh', (_e, verified) => { try { return mgr.refresh({ verified: verified && typeof verified === 'object' ? verified : undefined, force: false }) } catch { return false } })
    handle('recovery:accept', (_e, owner, s) => (hex(owner) && set(s) ? mgr.accept(owner, s) : false))
    handle('recovery:decline', (_e, owner, s) => (hex(owner) && set(s) ? mgr.decline(owner, s) : false))
    handle('recovery:forget', (_e, owner, s) => (hex(owner) && set(s) ? mgr.forget(owner, s) : false))
    handle('recovery:help', async (_e, owner, s, code) => {
      if (!hex(owner) || !set(s) || typeof code !== 'string') throw new Error('Datos no válidos.')
      return mgr.help({ owner, set: s, code: code.slice(0, 200), myName: d.getActive()?.name || 'Alguien' })
    })
    // el equipo nuevo (pantalla de bienvenida)
    handle('recovery:begin', () => begin())
    handle('recovery:status', () => sessionView())
    handle('recovery:confirm', () => confirm())
    handle('recovery:cancel', () => cancel())
  }

  function sessionView() {
    const { state, code, progress, helpers, name, rooms: n, roomNames, verified, error } = status
    return { state, ...(code ? { code } : {}), ...(progress ? { progress } : {}), ...(helpers ? { helpers } : {}), ...(name !== undefined ? { name, rooms: n, ...(roomNames ? { roomNames } : {}), ...(verified ? { verified } : {}) } : {}), ...(error ? { error } : {}) }
  }

  function shutdown() { for (const t of timers) { clearTimeout(t); clearInterval(t) } timers = []; clearTimeout(dirty); session?.stop('quit').catch(() => {}) }

  register(null) // los canales los registra main.js (con su comprobación de origen); aquí solo se dejan listos
  return { mgr, handlers, attach, start, roomsChanged, shutdown, begin, cancel, confirm }
}

module.exports = { createRecoveryMain }
