'use strict'
// Servidores de juego integrados — el cableado con Electron. La lógica vive en src/core/gamehost.js (procesos, descargas, estado) y los
// juegos en src/core/games/*.js; aquí solo se le da lo que necesita del sistema y se decide CUÁNDO abrir un servidor a la sala.
//
// SEGURIDAD (no la aflojes): lo único delicado de un servidor propio es abrirlo a otras personas. Eso solo ocurre aquí, en el proceso
// principal: la primera vez que se va a abrir un servidor, se pide confirmación con la ventana propia de Pchat (`consentwin.js`, que la
// interfaz no puede contestar) y esa decisión se recuerda POR SERVIDOR. Después se llama a `ports.create(…, { confirmed: true })`, que
// solo existe para este código (el IPC `ports:create` jamás lo pasa) y que nunca cubre un puerto delicado. Ningún IPC de este archivo
// puede marcar el consentimiento: `host.mark` solo lo escribe `reconcile` después de un «sí» de la ventana.
const path = require('path')
const os = require('os')
const { GameHost, defaultRamMb } = require('../core/gamehost')
const minecraft = require('../core/games/minecraft')
const { safeLabel } = require('../core/rcproto')

const ID = /^[0-9a-f]{12}$/
const id = (v) => (typeof v === 'string' && ID.test(v) ? v : null)
const intIn = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined)

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {{ask:(spec:object) => Promise<{ok:boolean, checked:boolean}>}} d.consent ventana de confirmación (src/main/consentwin.js)
 * @param {string} d.dataDir carpeta de datos del usuario
 * @param {() => Array<{room:{id:string,name:string}, node:import('../core/node').ChatNode}>} d.getEntries todas las salas
 * @param {() => string|null} d.getRoomId sala activa
 * @param {(type:string, data:object) => void} d.send manda algo a la interfaz
 * @param {(m:string) => void} [d.log]
 */
function createGameMain(d) {
  const env = d.env || process.env
  const log = d.log || (() => {})
  const providers = env.HUMBLECHAT_FAKE_GAME ? { minecraft: require('../core/games/fake') } : { minecraft }
  let limits
  try { if (env.HUMBLECHAT_GAMES_LIMITS) limits = JSON.parse(env.HUMBLECHAT_GAMES_LIMITS) } catch {}
  const host = new GameHost({ dir: path.join(d.dataDir, 'gameservers'), providers, log, env, limits })

  const shares = new Map() // servidor → { node, ids: [id de compartido], port }
  const shareError = new Map() // servidor → texto
  const busy = new Set()
  let notifyTimer = null
  const entryOf = (roomId) => d.getEntries().find((e) => e.room.id === roomId) || null

  const emit = (ev) => { try { d.send('gs', { ev }) } catch {} }
  const changed = () => { clearTimeout(notifyTimer); notifyTimer = setTimeout(() => emit({ kind: 'change' }), 150) }

  function closeShare(sid) {
    const s = shares.get(sid)
    if (!s) return
    shares.delete(sid)
    for (const x of s.ids) { try { s.node.ports.stopShare(x) } catch {} }
  }

  /** La confirmación de abrir ESTE servidor a la sala. Se pide una sola vez por servidor. */
  async function askOpen(rec, roomName) {
    const prov = providers[rec.game]
    const name = safeLabel(rec.name, 40) || 'tu servidor'
    const r = await d.consent.ask({
      icon: 'server', title: 'Abrir tu servidor a la sala',
      question: `¿Abrir «${name}» a toda la sala?`,
      chip: `${prov.name} · puerto ${rec.port}`,
      lead: `Los miembros de «${safeLabel(roomName, 40)}» podrán entrar a tu servidor desde su juego. Nadie verá tu dirección IP: todo va por la conexión cifrada de Pchat.`,
      points: [
        { k: 'ok', t: 'Solo se abre este servidor: ni tus archivos ni tu pantalla.' },
        { k: 'ok', t: 'Se abre al encenderlo y se cierra al apagarlo; puedes cerrarlo a la sala cuando quieras.' },
        { k: 'info', t: 'Te lo pregunto solo esta vez: las próximas veces se abrirá solo.' }
      ],
      details: [
        'Los miembros de ahora y los que entren después podrán conectarse mientras el servidor esté encendido.',
        'Quien se conecte llegará a tu servidor como si estuviera en tu equipo; en Minecraft eso no da permisos especiales (nadie es operador salvo que tú lo hagas).'
      ],
      confirm: 'Abrir a la sala', cancel: 'Ahora no'
    })
    return r.ok === true
  }

  /** Deja el compartido de cada servidor como debe estar: abierto si está encendido y la persona lo quiere; cerrado si no. */
  async function reconcile(sid) {
    const rec = host.get(sid)
    const view = host.view(sid)
    if (!rec || !view) { closeShare(sid); shareError.delete(sid); return }
    const want = view.status === 'running' && rec.open === true
    const cur = shares.get(sid)
    if (!want) { if (cur) { closeShare(sid); changed() } return }
    const entry = entryOf(rec.room)
    if (!entry) { if (cur) closeShare(sid); if (shareError.get(sid) !== 'noroom') { shareError.set(sid, 'noroom'); changed() } return }
    if (cur) {
      if (cur.node !== entry.node || cur.port !== rec.port) closeShare(sid) // la sala se reinició o el servidor cambió de puerto: se vuelve a abrir
      else if (!cur.ids.every((x) => entry.node.ports.shares.has(x))) { closeShare(sid); host.mark(sid, { open: false }); return } // lo dejó de compartir desde «Jugar juntos»: se respeta
      else return
    }
    if (busy.has(sid)) return
    busy.add(sid)
    try {
      if (!rec.consented) {
        if (!(await askOpen(rec, entry.room.name))) { host.mark(sid, { open: false }); return }
        host.mark(sid, { consented: true })
      }
      if (host.view(sid)?.status !== 'running' || host.get(sid)?.open !== true) return // mientras decidía, cambió
      const made = await entry.node.ports.create({ port: rec.port, name: rec.name, protos: providers[rec.game].protos, all: true }, { confirmed: true })
      shares.set(sid, { node: entry.node, ids: made.map((m) => m.id), port: rec.port })
      shareError.delete(sid)
      log(`servidores: «${rec.name}» abierto a la sala (puerto ${rec.port})`)
      emit({ kind: 'shared', id: sid, name: rec.name })
    } catch (e) {
      shareError.set(sid, String(e?.message || e).slice(0, 200))
      log(`servidores: no se pudo abrir «${rec.name}»: ${e?.message}`)
    } finally { busy.delete(sid); changed() }
  }
  const reconcileAll = () => { for (const r of host.list()) reconcile(r.id).catch(() => {}); for (const sid of [...shares.keys()]) if (!host.get(sid)) closeShare(sid) }

  const seenStatus = new Map()
  host.on('change', (sid) => {
    changed()
    const v = host.view(sid)
    if (!v) return
    const prev = seenStatus.get(sid)
    if (prev !== v.status) {
      seenStatus.set(sid, v.status)
      if (v.status === 'running') emit({ kind: 'ready', id: sid, name: v.name })
      else if (v.status === 'error') emit({ kind: 'error', id: sid, name: v.name, error: v.error })
    }
    reconcile(sid).catch(() => {})
  })
  host.on('down', (sid) => reconcile(sid).catch(() => {}))
  const timer = setInterval(reconcileAll, 4000)
  timer.unref?.()

  const decorate = (v) => ({ ...v, shared: shares.has(v.id), shareError: shareError.get(v.id) && shareError.get(v.id) !== 'noroom' ? shareError.get(v.id) : null, roomName: entryOf(v.room)?.room.name || null, roomGone: !entryOf(v.room) })

  function state() {
    return {
      games: host.games(),
      servers: host.list().map(decorate),
      sys: { ramDefaultMb: defaultRamMb(), totalMemMb: Math.round(os.totalmem() / 1048576), platform: process.platform },
      roomId: d.getRoomId?.() || null
    }
  }

  function register(handle) {
    handle('gs:state', () => state())
    handle('gs:versions', async (_e, game) => {
      const prov = typeof game === 'string' ? providers[game] : null
      if (!prov?.versions) return { latest: null, list: [] }
      try { const v = await prov.versions(); return { latest: v.latest, list: v.list.slice(0, 40).map((x) => x.id) } } catch { return { latest: null, list: [] } }
    })
    handle('gs:create', async (_e, o) => {
      if (!o || typeof o !== 'object') throw new Error('Datos no válidos.')
      const roomId = d.getRoomId?.()
      const entry = roomId && entryOf(roomId)
      if (!entry) throw new Error('Abre primero una sala: tu servidor se abre a sus miembros.')
      const v = await host.create({
        game: typeof o.game === 'string' ? o.game : '', name: typeof o.name === 'string' ? o.name : '', eula: o.eula === true,
        version: typeof o.version === 'string' ? o.version : undefined, ramMb: intIn(o.ramMb, 512, 65536), maxPlayers: intIn(o.maxPlayers, 1, 100),
        room: roomId, open: o.share !== false
      })
      log(`servidores: creado «${v.name}» (${v.gameName})`)
      return decorate(v)
    })
    handle('gs:start', async (_e, sid) => { const i = id(sid); if (!i) throw new Error('Datos no válidos.'); return decorate(await host.start(i)) })
    handle('gs:stop', async (_e, sid) => { const i = id(sid); if (!i) throw new Error('Datos no válidos.'); const v = await host.stop(i); return v && decorate(v) })
    handle('gs:cancel', (_e, sid) => { const i = id(sid); return i ? host.cancel(i) : false })
    handle('gs:remove', async (_e, sid, opts) => { const i = id(sid); if (!i) throw new Error('Datos no válidos.'); closeShare(i); return host.remove(i, { keepFiles: opts?.keepFiles === true }) })
    handle('gs:logs', (_e, sid) => { const i = id(sid); return i ? host.logs(i) : [] })
    handle('gs:open', (_e, sid, on) => {
      const i = id(sid)
      if (!i || !host.get(i)) throw new Error('Ese servidor ya no existe.')
      host.mark(i, { open: on === true })
      shareError.delete(i)
      reconcile(i).catch(() => {})
      return true
    })
    handle('gs:folder', async (_e, sid) => {
      const i = id(sid)
      if (!i || !host.get(i)) throw new Error('Ese servidor ya no existe.')
      const err = await d.electron.shell.openPath(host._serverDir(i))
      if (err) throw new Error('No se pudo abrir la carpeta: ' + err)
      return true
    })
  }

  return {
    host, register, state,
    /** Puertos de los servidores de Pchat: «Jugar juntos» no los ofrece como si fueran de otro programa. */
    managedPorts: () => host.managedPorts(),
    /** ¿Hay algo en marcha que merezca esperar al cerrar Pchat? */
    busy: () => host.list().some((s) => ['running', 'starting', 'stopping', 'preparing'].includes(s.status)),
    reconcileAll,
    /** Al cerrar Pchat: apaga los servidores guardando el mundo. */
    shutdown: async () => { clearInterval(timer); clearTimeout(notifyTimer); for (const sid of [...shares.keys()]) closeShare(sid); await host.shutdown({ graceMs: 30_000 }) }
  }
}

module.exports = { createGameMain }
