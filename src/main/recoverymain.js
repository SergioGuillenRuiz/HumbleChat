'use strict'
// Recuperar la cuenta con amigos — el cableado con Electron. La lógica y los límites viven en src/core/recoverymgr.js, recoveryauto.js y
// recoverysession.js (sin Electron); aquí solo se les da lo que el sistema tiene que poner: el DIÁLOGO NATIVO con el que un amigo entrega su
// parte (la interfaz no puede contestarlo ni falsearlo; sin él no se entrega nada), el temporizador del planificador automático, la sesión del
// equipo nuevo en la pantalla de bienvenida y los enganches con los nodos de las salas.
const fs = require('fs')
const path = require('path')
const { safeLabel } = require('../core/rcproto')
const { Recovery } = require('../core/recoverymgr')
const { RecoveryAuto } = require('../core/recoveryauto')
const { RecoverySession } = require('../core/recoverysession')
const backup = require('../core/backup')
const R = require('../core/recovery')

const PENDING_TTL_MS = 7 * 24 * 3600 * 1000 // las partes que ya te dieron se conservan esto aunque cierres la aplicación (cada amigo ayuda cuando puede)

const REFRESH_FIRST_MS = 30_000
const REFRESH_EVERY_MS = 30 * 60_000

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {() => import('electron').BrowserWindow|null} d.getWin
 * @param {{ask:(spec:object) => Promise<{ok:boolean, checked:boolean}>}} d.consent ventana de confirmación (src/main/consentwin.js)
 * @param {() => any} d.getRooms RoomStore
 * @param {() => string} d.getIdentityDir
 * @param {() => import('../core/vault').Vault} d.getVault
 * @param {(roomId:string) => import('../core/node').ChatNode|null} d.getNode
 * @param {() => import('../core/node').ChatNode|null} d.getActive nodo de la sala activa
 * @param {() => string|null} d.getActiveRoomId
 * @param {() => Promise<void>} d.startAll arranca las salas restauradas
 * @param {() => {bootstrap?:string[], dhtOpts:object}} d.netOpts
 * @param {(type:string, data:object) => void} d.send
 * @param {(k:string) => any} [d.getSetting] ajustes (`recoveryAuto` y `recoveryKeep`, ambos activados por defecto)
 * @param {(patch:object) => void} [d.setSettings]
 * @param {(m:string) => void} [d.log]
 */
function createRecoveryMain(d) {
  const env = d.env || process.env
  const log = d.log || (() => {})
  const rooms = d.getRooms()
  const mgr = new Recovery({ dir: d.getIdentityDir(), identityDir: d.getIdentityDir(), vault: d.getVault(), getRooms: () => rooms.list(), getNode: d.getNode, getAnyNode: () => d.getActive() })
  let timers = []
  // Lo normal: sin preguntar nada. `recoveryAuto`: tu cuenta se reparte sola entre amigos conectados y se repara sola. `recoveryKeep`: la parte
  // que te piden los amigos se guarda sola (cifrada: por sí sola no da acceso a nada). Cada una se desactiva en Ajustes → Mi cuenta; solo
  // pruebas: HUMBLECHAT_RECOVERY_AUTO=off.
  const autoOn = () => env.HUMBLECHAT_RECOVERY_AUTO !== 'off' && d.getSetting?.('recoveryAuto') !== false
  mgr.autoKeep = () => env.HUMBLECHAT_RECOVERY_AUTO !== 'off' && d.getSetting?.('recoveryKeep') !== false
  let autoLimits
  try { autoLimits = env.HUMBLECHAT_RECOVERY_AUTO_MS ? JSON.parse(env.HUMBLECHAT_RECOVERY_AUTO_MS) : undefined } catch { autoLimits = undefined } // solo pruebas: plazos MÁS cortos
  const auto = new RecoveryAuto({ mgr, getRooms: () => rooms.list(), getNode: d.getNode, enabled: autoOn, limits: autoLimits })

  // ───────────── Confirmación: entregar mi parte ─────────────
  // Ventana propia del proceso principal (consentwin.js): la interfaz no puede contestarla ni falsearla. «Cancelar» es el foco inicial.
  mgr.confirmHelp = async (info) => {
    const win = d.getWin()
    const who = safeLabel(info.ownerName)
    try { win?.flashFrame(true) } catch {}
    const r = await d.consent.ask({
      icon: 'key', title: 'Ayudar a recuperar una cuenta',
      question: `¿Ayudar a ${who} a recuperar su cuenta?`,
      lead: `${who} dice haber cambiado de equipo y necesita ${info.t} de ${info.n} amigos para volver. Tú guardas una de las partes.`,
      points: [
        { k: 'warn', t: `Entrégala solo si ${who} te lo ha pedido a ti (te ha llamado o escrito). Si no te suena, cancela.` },
        { k: 'ok', t: 'Tu parte, por sí sola, no da acceso a nada.' },
        info.inRoom ? { k: 'info', t: `Se avisará en la sala, por si ${who} todavía tiene su equipo.` } : { k: 'warn', t: 'Ojo: no tienes conectada la sala de esa persona, así que no se podrá avisar en ella.' }
      ],
      details: [`Código de la persona: ${info.short}`, 'Tu equipo se conectará directamente con el equipo nuevo: quien lo use verá tu dirección IP.'],
      confirm: 'Entregar mi parte', cancel: 'Cancelar'
    })
    try { win?.flashFrame(false) } catch {}
    return r.ok === true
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
  mgr.on('ready', (o) => d.send('recovery', { kind: 'ready', replaced: !!o?.replaced }))
  // `kept` y `removed` NO llegan a la interfaz: quien guarda una parte no se entera hasta que le toca ayudar («a ciegas»: así no puede organizarse con otros ni sufrir presión)
  mgr.on('change', () => d.send('recovery', { kind: 'change' }))

  function start() {
    timers.push(setTimeout(() => { try { mgr.refresh() } catch (e) { log('recuperación: ' + e.message) } }, REFRESH_FIRST_MS))
    timers.push(setInterval(() => { try { mgr.refresh(); mgr.sweep() } catch (e) { log('recuperación: ' + e.message) } }, REFRESH_EVERY_MS))
    timers.push(setInterval(() => { auto.tick().catch((e) => log('recuperación: ' + e.message)) }, auto.limits.TICK_MS)) // se reparte sola y se repara sola
    for (const t of timers) t.unref?.()
  }

  /** Cambió la lista de salas (entrar o salir de una): lo que lleva la copia puede haber cambiado. */
  let dirty = null
  function roomsChanged() { clearTimeout(dirty); dirty = setTimeout(() => { try { mgr.refresh() } catch {} }, 20_000); dirty.unref?.() }

  // Las partes que ya han dado los amigos se guardan (cifradas con la clave de ESTE equipo) para no depender de que ayuden todos a la vez
  const pendingFile = () => path.join(d.getIdentityDir(), 'recovery-pending.json')
  function loadPending() {
    try {
      const x = d.getVault().readJson(pendingFile(), 'recovery-pending')
      if (!x || x.v !== 1 || !Number.isFinite(x.at) || Date.now() - x.at > PENDING_TTL_MS) return { packages: [], helpers: [] }
      return { packages: (Array.isArray(x.packages) ? x.packages : []).map((p) => R.cleanPackage(p)).filter(Boolean).slice(0, 64), helpers: Array.isArray(x.helpers) ? x.helpers.filter((h) => typeof h === 'string').slice(0, 16) : [] }
    } catch { return { packages: [], helpers: [] } }
  }
  function savePending(s) {
    try { fs.mkdirSync(d.getIdentityDir(), { recursive: true }); d.getVault().writeJson(pendingFile(), { v: 1, at: Date.now(), packages: s.packages, helpers: s.helpers }, 'recovery-pending') } catch (e) { log('recuperación: no se pudieron guardar las partes recibidas: ' + e.message) }
  }
  const clearPending = () => { try { fs.rmSync(pendingFile(), { force: true }) } catch {} }

  // ───────────── El equipo NUEVO (pantalla de bienvenida) ─────────────
  let session = null
  let status = { state: 'idle' }
  let pendingResult = null // la cuenta ya abierta con las partes, a la espera de que la persona confirme que es la suya
  let pendingTimer = null
  const drop = () => { pendingResult = null; clearTimeout(pendingTimer) }

  async function begin() {
    if (rooms.locked || rooms.list().length) throw new Error('Solo se puede recuperar desde la pantalla de bienvenida: sal de todas tus salas para llegar a ella.')
    await stopSession() // se reinicia la sesión SIN borrar lo que los amigos ya entregaron
    const { bootstrap, dhtOpts } = d.netOpts()
    let limits
    try { limits = env.HUMBLECHAT_RECOVERY_LIMITS ? JSON.parse(env.HUMBLECHAT_RECOVERY_LIMITS) : undefined } catch { limits = undefined } // solo pruebas: plazos MÁS cortos
    const prev = loadPending()
    const s = new RecoverySession({ bootstrap, dhtOpts, limits, packages: prev.packages, helpers: prev.helpers })
    session = s
    status = { state: 'starting', code: null, progress: [], helpers: [...s.helpers], restored: s.restored }
    s.on('progress', (p) => { if (session === s) { status = { ...status, progress: p.progress, helpers: p.helpers }; savePending(s) } })
    s.on('closed', (why) => { if (session === s && status.state === 'listening') status = { ...status, state: why === 'timeout' ? 'expired' : 'closed' } })
    s.on('done', (r) => {
      // Todavía NO se aplica: quien conociera el código podría haber mandado una cuenta suya con partes consistentes. La persona ve
      // de quién es y cuántas salas trae y confirma que es la suya (o la descarta).
      if (session !== s) return
      pendingResult = r
      savePending(s) // por si se cierra la aplicación antes de confirmar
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
    clearPending() // ya no hacen falta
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

  /** Para la sesión conservando lo recibido (reiniciarla, cerrar la aplicación). */
  async function stopSession() {
    const s = session
    session = null
    drop()
    if (s) await s.stop('cancel').catch(() => {})
    if (status.state !== 'done') status = { state: 'idle' }
  }

  /** La persona cancela o descarta: se olvida TODO lo recibido (incluida una cuenta que no es la suya). */
  async function cancel() {
    await stopSession()
    clearPending()
    return true
  }

  // ───────────── Lo que se puede pedir desde la interfaz ─────────────
  const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  const set = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)

  const handlers = {}
  function register(handle0) {
    const handle = (name, fn) => { handlers[name] = fn; handle0?.(name, fn) }
    handle('recovery:state', () => ({ owner: mgr.ownerView(), custody: mgr.custodyView(), session: sessionView(), auto: auto.view() }))
    handle('recovery:auto', async () => { await auto.tick(); return auto.view() }) // «mírala ya» (al activar el ajuste o al abrir Ajustes)
    handle('recovery:setup', async (_e, o) => {
      const roomId = d.getActiveRoomId()
      if (!roomId || !o || typeof o !== 'object') throw new Error('No hay ninguna sala abierta.')
      return mgr.setup({ room: roomId, custodians: Array.isArray(o.custodians) ? o.custodians.filter(hex).slice(0, 8) : [], t: Number.isInteger(o.t) ? o.t : undefined, verified: o.verified && typeof o.verified === 'object' ? o.verified : {} })
    })
    handle('recovery:revoke', async () => { const r = await mgr.revoke(); d.setSettings?.({ recoveryAuto: false }); return r }) // «dejar de usarla» es un no: el planificador no la vuelve a preparar solo
    handle('recovery:refresh', (_e, verified) => { try { return mgr.refresh({ verified: verified && typeof verified === 'object' ? verified : undefined, force: false }) } catch { return false } })
    handle('recovery:accept', (_e, owner, s) => (hex(owner) && set(s) ? mgr.accept(owner, s) : false))
    handle('recovery:decline', (_e, owner, s) => (hex(owner) && set(s) ? mgr.decline(owner, s) : false))
    handle('recovery:forget', (_e, owner, s) => (hex(owner) && set(s) ? mgr.forget(owner, s) : false))
    handle('recovery:help', async (_e, owner, s, code) => {
      if (!hex(owner) || (s != null && !set(s)) || typeof code !== 'string') throw new Error('Datos no válidos.')
      return mgr.help({ owner, set: s ?? undefined, code: code.slice(0, 200), myName: d.getActive()?.name || 'Alguien' }) // sin `s`, la parte más nueva de esa persona
    })
    // el equipo nuevo (pantalla de bienvenida)
    handle('recovery:begin', () => begin())
    handle('recovery:status', () => sessionView())
    handle('recovery:confirm', () => confirm())
    handle('recovery:cancel', () => cancel())
  }

  function sessionView() {
    const { state, code, progress, helpers, restored, name, rooms: n, roomNames, verified, error } = status
    return { state, ...(code ? { code } : {}), ...(restored ? { restored } : {}), ...(progress ? { progress } : {}), ...(helpers ? { helpers } : {}), ...(name !== undefined ? { name, rooms: n, ...(roomNames ? { roomNames } : {}), ...(verified ? { verified } : {}) } : {}), ...(error ? { error } : {}) }
  }

  function shutdown() { for (const t of timers) { clearTimeout(t); clearInterval(t) } timers = []; clearTimeout(dirty); session?.stop('quit').catch(() => {}) } // al salir se CONSERVAN las partes recibidas

  register(null) // los canales los registra main.js (con su comprobación de origen); aquí solo se dejan listos
  return { mgr, auto, handlers, attach, start, roomsChanged, shutdown, begin, cancel, confirm }
}

module.exports = { createRecoveryMain }
