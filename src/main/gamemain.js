'use strict'
// Servidores de juego propios — el cableado con Electron. La lógica vive en src/core/gamehost.js (procesos y estado) y src/core/gameplan.js
// (qué hay en la carpeta y cómo se lanza); aquí solo se le da lo que necesita del sistema, se eligen los archivos con el diálogo del SISTEMA
// y se decide CUÁNDO abrir un servidor a la sala. Hay dos caminos para tener un servidor: traer la carpeta (lo normal para cualquier juego) o, solo
// para Minecraft, pedir a Pchat que lo instale (`gameinstall.js`: el servidor oficial y, si hace falta, el Java de Mojang, con su SHA-1 comprobado).
//
// SEGURIDAD (no la aflojes): lo único delicado de un servidor propio es abrirlo a otras personas. Eso solo ocurre aquí, en el proceso
// principal: la primera vez que se va a abrir un servidor, se pide confirmación con la ventana propia de Pchat (`consentwin.js`, que la
// interfaz no puede contestar) y esa decisión se recuerda POR SERVIDOR. Después se llama a `ports.create(…, { confirmed: true })`, que
// solo existe para este código (el IPC `ports:create` jamás lo pasa) y que nunca cubre un puerto delicado. Ningún IPC de este archivo
// puede marcar el consentimiento: `host.mark` solo lo escribe `reconcile` después de un «sí» de la ventana.
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { GameHost, defaultRamMb } = require('../core/gamehost')
const plan = require('../core/gameplan')
const javart = require('../core/javart')
const { Installer, InstallError } = require('../core/gameinstall')
const minecraft = require('../core/games/minecraft')
const terraria = require('../core/games/terraria')
const factorio = require('../core/games/factorio')
const { Backups, BackupError } = require('../core/gamebackups')
const { createRotMain } = require('./rotmain')
const saves = require('../core/gamesaves')
const { safeLabel } = require('../core/rcproto')

const ID = /^[0-9a-f]{12}$/
const id = (v) => (typeof v === 'string' && ID.test(v) ? v : null)
const intIn = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined)
const PICK_TTL = 15 * 60_000
const MAX_PICKS = 8

/**
 * @param {object} d
 * @param {typeof import('electron')} d.electron
 * @param {() => import('electron').BrowserWindow|null} [d.getWin] ventana principal (para que los diálogos del sistema cuelguen de ella)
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
  // Un gancho por juego con plantilla (lo propio de cada uno: configuración, consola, jugadores, opciones). Con HUMBLECHAT_FAKE_GAME, los mismos
  // pero arrancando un servidor falso en vez del programa del juego (solo pruebas).
  const fakeGames = env.HUMBLECHAT_FAKE_GAME ? require('../core/games/fake') : null
  const hooks = fakeGames ? { minecraft: fakeGames, terraria: fakeGames.terraria, factorio: fakeGames.factorio } : { minecraft, terraria, factorio }
  let limits
  try { if (env.HUMBLECHAT_GAMES_LIMITS) limits = JSON.parse(env.HUMBLECHAT_GAMES_LIMITS) } catch {}
  const baseDir = path.join(d.dataDir, 'gameservers')
  const runtimeDir = path.join(baseDir, 'runtime') // el Java que instala Pchat (solo si la persona pide la instalación automática y no hay uno que sirva)
  const host = new GameHost({ dir: baseDir, hooks, log, env, limits, javaDirs: [runtimeDir] })
  const backups = new Backups({ dir: path.join(baseDir, 'backups'), log, limits })
  const backupInfo = new Map() // servidor → { count, size, last } (se refresca al hacer, borrar o restaurar copias)
  const backupMsg = new Map() // servidor → { state: 'working'|'error', what, error? }
  // Solo pruebas: un «Mojang» local (en una aplicación empaquetada que no es de pruebas, envguard borra estas variables)
  let mojang = {}
  try { if (env.HUMBLECHAT_MOJANG_TEST) mojang = JSON.parse(env.HUMBLECHAT_MOJANG_TEST) } catch {}
  const installer = new Installer({ meta: typeof mojang.meta === 'string' ? mojang.meta : undefined, origins: Array.isArray(mojang.origins) ? mojang.origins.filter((x) => typeof x === 'string') : [], limits: mojang.limits, log })
  let installing = null // { version, step, pct, ac } (una instalación a la vez)
  // Lo que la persona ha elegido en los diálogos del sistema (carpeta y archivo de arranque). La interfaz solo recibe un número y nombres
  // relativos: las rutas y lo que se ejecuta no salen de aquí hacia ella ni vuelven de ella.
  const picks = new Map()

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
    const view = host.view(rec.id)
    const name = safeLabel(rec.name, 40) || 'tu servidor'
    const r = await d.consent.ask({
      icon: 'server', title: 'Abrir tu servidor a la sala',
      question: `¿Abrir «${name}» a toda la sala?`,
      chip: `${view?.gameName || 'Servidor propio'} · puerto ${rec.port}`,
      lead: `Los miembros de «${safeLabel(roomName, 40)}» podrán entrar a tu servidor desde su juego. Nadie verá tu dirección IP: todo va por la conexión cifrada de Pchat.`,
      points: [
        { k: 'ok', t: 'Solo se abre este servidor: ni tus archivos ni tu pantalla.' },
        { k: 'ok', t: 'Se abre al encenderlo y se cierra al apagarlo; puedes cerrarlo a la sala cuando quieras.' },
        { k: 'info', t: 'Te lo pregunto solo esta vez: las próximas veces se abrirá solo.' }
      ],
      details: [
        'Los miembros de ahora y los que entren después podrán conectarse mientras el servidor esté encendido.',
        'Quien se conecte llegará a tu servidor como si estuviera en tu equipo: lo que pueda hacer allí lo decide el propio juego (en Minecraft, nadie es operador salvo que tú lo hagas).'
      ],
      confirm: 'Abrir a la sala', cancel: 'Ahora no'
    })
    return r.ok === true
  }

  /** Pasa a lo ya abierto la lista de quién puede entrar (`all` = toda la sala). Solo estrecha: nunca da más de lo confirmado. */
  function applyAccess(sid) {
    const rec = host.get(sid); const cur = shares.get(sid)
    if (!rec || !cur) return
    const all = rec.access.mode === 'all'
    for (const x of cur.ids) { try { cur.node.ports.setAccess(x, { all, allow: rec.access.allow }) } catch {} }
  }
  host.on('access', (sid) => { applyAccess(sid); reconcile(sid).catch(() => {}); changed() })

  /** Deja el compartido de cada servidor como debe estar: abierto si está encendido y la persona lo quiere; cerrado si no. */
  async function reconcile(sid) {
    const rec = host.get(sid)
    const view = host.view(sid)
    if (!rec || !view) { closeShare(sid); shareError.delete(sid); return }
    const noOne = rec.access.mode === 'list' && !rec.access.allow.length // «solo yo»: no se abre a nadie
    const want = view.status === 'running' && rec.open === true && !noOne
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
      // Se abre SIEMPRE a toda la sala (lo que la persona confirmó) y, si eligió «solo algunos», se restringe enseguida: el acceso solo se estrecha.
      const made = await entry.node.ports.create({ port: rec.port, name: rec.name, protos: rec.protos, all: true }, { confirmed: true })
      shares.set(sid, { node: entry.node, ids: made.map((m) => m.id), port: rec.port })
      applyAccess(sid)
      shareError.delete(sid)
      log(`servidores: «${rec.name}» abierto a la sala (puerto ${rec.port})`)
      emit({ kind: 'shared', id: sid, name: rec.name })
    } catch (e) {
      shareError.set(sid, String(e?.message || e).slice(0, 200))
      log(`servidores: no se pudo abrir «${rec.name}»: ${e?.message}`)
    } finally { busy.delete(sid); changed() }
  }
  // Alojamiento rotativo (rotmain.js): servidores cuyo mundo viaja entre miembros y que enciende quien le toca.
  const rm = createRotMain({ host, hooks, backups, consent: d.consent, getEntries: d.getEntries, emit, changed, reconcile, log, lease: limits?.rotLease })
  const reconcileAll = () => { rm.reconcileAll(); for (const r of host.list()) reconcile(r.id).catch(() => {}); for (const sid of [...shares.keys()]) if (!host.get(sid)) closeShare(sid) }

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

  /** Quién está usando AHORA lo que se abrió a la sala (conexiones por Pchat, no jugadores del juego). */
  function peersOf(sid) {
    const cur = shares.get(sid)
    if (!cur) return []
    const per = new Map()
    try {
      for (const sh of cur.node.ports.snapshot().shares) if (cur.ids.includes(sh.id)) for (const p of sh.peers) per.set(p.id, { id: p.id, name: p.name, count: (per.get(p.id)?.count || 0) + p.count })
    } catch {}
    return [...per.values()]
  }

  const decorate = (v) => ({ ...v, rotStatus: rm.status(v.id), backups: backupInfo.get(v.id) || { count: 0, size: 0, last: 0 }, backupState: backupMsg.get(v.id) || null, peers: peersOf(v.id), shared: shares.has(v.id), shareError: shareError.get(v.id) && shareError.get(v.id) !== 'noroom' ? shareError.get(v.id) : null, roomName: entryOf(v.room)?.room.name || null, roomGone: !entryOf(v.room) })

  function state() {
    return {
      games: host.games(),
      servers: host.list().map(decorate),
      rotKnown: rm.known(), // servidores rotativos que anuncian las salas abiertas y que aún no puedo alojar
      sys: { ramDefaultMb: defaultRamMb(), totalMemMb: Math.round(os.totalmem() / 1048576), platform: process.platform },
      roomId: d.getRoomId?.() || null,
      install: installing ? { version: installing.version, step: installing.step, pct: installing.pct } : null
    }
  }

  // ───────────── Elegir la carpeta y el archivo con los diálogos del SISTEMA ─────────────
  const gc = () => { const now = Date.now(); for (const [k, v] of picks) if (now - v.at > PICK_TTL) picks.delete(k); while (picks.size > MAX_PICKS) picks.delete(picks.keys().next().value) }
  const hex = (n) => crypto.randomBytes(n).toString('hex')

  /** Lo que ve la interfaz de una carpeta elegida: sin rutas absolutas de archivos, solo nombres relativos y lo que se averiguó. */
  async function pickView(pid) {
    const p = picks.get(pid)
    if (!p) return null
    const a = p.analysis
    const java = a.candidates.some((c) => c.kind === 'jar') ? await javart.findJava(8, { env, extraDirs: [runtimeDir] }).catch(() => null) : null
    return {
      pick: pid, folder: a.folder, dir: a.dir,
      game: a.game ? { id: a.game.id, name: a.game.name, port: a.mc?.port || a.game.port, protos: a.game.protos, tip: a.game.tip || null } : null,
      candidates: a.candidates.map((c, n) => ({ n, rel: c.rel, kind: c.kind })),
      eula: !!a.mc?.eula, mc: a.mc ? { port: a.mc.port, maxPlayers: a.mc.maxPlayers, offline: a.mc.offline } : null,
      installed: p.installed || null,
      java: java ? { major: java.major } : null, needsJava: a.candidates.some((c) => c.kind === 'jar') && !java
    }
  }

  async function chooseDir() {
    if (env.HUMBLECHAT_GS_PICK_DIR) return env.HUMBLECHAT_GS_PICK_DIR // solo pruebas: sin diálogo
    const r = await d.electron.dialog.showOpenDialog(d.getWin?.() || undefined, { title: 'Elige la carpeta de tu servidor', properties: ['openDirectory'] })
    return r.canceled || !r.filePaths?.[0] ? null : r.filePaths[0]
  }

  async function chooseFile(dir) {
    if (env.HUMBLECHAT_GS_PICK_FILE) return env.HUMBLECHAT_GS_PICK_FILE // solo pruebas: sin diálogo
    const r = await d.electron.dialog.showOpenDialog(d.getWin?.() || undefined, { title: 'Elige el archivo que arranca el servidor', defaultPath: dir, properties: ['openFile'] })
    return r.canceled || !r.filePaths?.[0] ? null : r.filePaths[0]
  }

  /** Lo que se ejecutaría, dicho en llano, para la confirmación de los argumentos que la persona ha escrito a mano. */
  async function askRun(rec, command) {
    const r = await d.consent.ask({
      icon: 'server', title: 'Ejecutar tu servidor',
      question: `¿Arrancar «${safeLabel(rec.name, 40) || 'tu servidor'}» con estos ajustes?`,
      chip: 'Se ejecuta en tu equipo',
      lead: 'Pchat arrancará el programa que elegiste con los argumentos que has escrito, exactamente así:',
      points: [{ k: 'info', t: command.slice(0, 240) }, { k: 'ok', t: 'Solo se pregunta al crearlo; después se enciende y se apaga con un clic.' }],
      details: ['El programa se ejecuta con tus permisos, igual que si lo lanzaras tú a mano. Pchat no añade nada más a la orden salvo la memoria si es un .jar.'],
      confirm: 'Arrancar', cancel: 'Cancelar'
    })
    return r.ok === true
  }

  // ───────────── Copias de seguridad ─────────────
  async function refreshBackupInfo(sid) {
    try {
      const l = await backups.list(sid)
      backupInfo.set(sid, { count: l.length, size: l.reduce((n, b) => n + b.size, 0), last: l[0]?.at || 0 })
    } catch {}
    changed()
  }

  /** Hace una copia (con el servidor encendido o apagado). Una a la vez por servidor; el avance y el resultado llegan por `changed`. */
  async function makeBackup(sid, kind) {
    const rec = host.get(sid); const v = host.view(sid)
    if (!rec || !v) throw new BackupError('Ese servidor ya no existe.')
    if (backups.isBusy(sid)) throw new BackupError('Ya hay una copia en marcha: espera a que termine.')
    const hook = rec.game ? hooks[rec.game] : null
    const live = v.status === 'running' && hook?.SNAPSHOT
    const snap = hook?.SNAPSHOT
    backupMsg.set(sid, { state: 'working', what: kind === 'auto' ? 'Copia automática' : 'Copia de seguridad' }); changed()
    try {
      const r = await backups.create(rec, {
        kind, keep: rec.policy.backupKeep,
        // Minecraft congela el guardado (off → flush → on); los juegos que no pueden (Terraria, Factorio) solo fuerzan un guardado (flush).
        freeze: live ? async () => { if (snap.off) host.command(sid, snap.off); host.command(sid, snap.flush); await host.waitLog(sid, snap.done, 8000) } : undefined,
        thaw: live && snap.on ? async () => { try { host.command(sid, snap.on) } catch {} } : undefined
      })
      backupMsg.delete(sid)
      emit({ kind: 'backup', id: sid, name: rec.name, auto: kind === 'auto', ok: true })
      await refreshBackupInfo(sid)
      return r
    } catch (e) {
      const msg = e instanceof BackupError ? e.message : 'No se pudo hacer la copia: ' + (e?.message || 'error')
      backupMsg.set(sid, { state: 'error', what: 'Copia de seguridad', error: msg }); changed()
      setTimeout(() => { if (backupMsg.get(sid)?.state === 'error') { backupMsg.delete(sid); changed() } }, 15_000).unref?.()
      if (kind === 'auto') emit({ kind: 'backup', id: sid, name: rec.name, auto: true, ok: false, error: msg })
      throw new BackupError(msg)
    }
  }

  // Política de copias automáticas: cada N horas mientras el servidor está encendido, y una al apagarse si la persona lo pidió.
  const lastAuto = new Map()
  const hourMs = () => host.limits.MIN_MS * 60
  const backupTimer = setInterval(async () => {
    for (const v of host.list()) {
      const rec = host.get(v.id)
      if (!rec || !rec.policy.backupEveryH || v.status !== 'running' || backups.isBusy(v.id)) continue
      if (!lastAuto.has(v.id)) lastAuto.set(v.id, Date.now()) // la primera cuenta desde que se encendió
      if (Date.now() - lastAuto.get(v.id) < rec.policy.backupEveryH * hourMs()) continue
      lastAuto.set(v.id, Date.now())
      await makeBackup(v.id, 'auto').catch(() => {})
    }
  }, Math.min(30_000, host.limits.POLICY_MS * 3))
  backupTimer.unref?.()
  host.on('ready', (sid) => lastAuto.set(sid, Date.now()))
  host.on('down', (sid) => {
    const rec = host.get(sid)
    if (rec?.policy.backupOnStop && host.view(sid)?.status === 'stopped') makeBackup(sid, 'auto').catch(() => {})
  })
  host.on('autostop', (sid) => emit({ kind: 'autostop', id: sid, name: host.get(sid)?.name }))
  host.on('schedstart', (sid) => emit({ kind: 'schedstart', id: sid, name: host.get(sid)?.name }))
  host.on('schedstop', (sid) => emit({ kind: 'schedstop', id: sid, name: host.get(sid)?.name }))
  host.on('restarting', (sid) => emit({ kind: 'restarting', id: sid, name: host.get(sid)?.name }))
  let logTimer = null
  const logged = new Set()
  host.on('log', (sid) => { logged.add(sid); if (!logTimer) logTimer = setTimeout(() => { logTimer = null; for (const x of logged) emit({ kind: 'log', id: x }); logged.clear() }, 120) })
  for (const v of host.list()) refreshBackupInfo(v.id)

  /** Pregunta con la ventana propia de Pchat antes de sustituir un mundo: restaurar pisa lo que hay ahora. */
  async function askRestore(rec, b) {
    const r = await d.consent.ask({
      icon: 'server', title: 'Restaurar una copia',
      question: `¿Volver «${safeLabel(rec.name, 40) || 'tu servidor'}» a la copia del ${new Date(b.at).toLocaleString('es')}?`,
      chip: 'Se sustituye el mundo actual',
      lead: 'El mundo y las listas de jugadores vuelven a como estaban en esa copia. Lo que hayáis hecho después se pierde… salvo que antes guardo una copia de cómo está ahora.',
      points: [
        { k: 'ok', t: 'Antes de nada se guarda una copia «previa» de lo de ahora: puedes deshacerlo restaurándola.' },
        { k: 'info', t: 'El servidor tiene que estar apagado (ya lo está).' }
      ],
      details: ['Solo se sustituyen el mundo y los archivos de partida que trae la copia; el servidor, su programa y su configuración de Pchat no se tocan.'],
      confirm: 'Restaurar', cancel: 'Cancelar'
    })
    return r.ok === true
  }

  const needServer = (sid) => { const i = id(sid); if (!i || !host.get(i)) throw new Error('Ese servidor ya no existe.'); return i }
  const wrapFs = (e) => { throw new Error(e instanceof saves.PathError || e instanceof BackupError ? e.message : (e?.code === 'ENOENT' ? 'Ya no existe.' : 'No se pudo: ' + (e?.message || 'error'))) }

  /** Por qué no se pudo pedir el turno, dicho en llano. */
  function rotWhy(r) {
    const T = {
      held: `Ya lo aloja ${r.holderName || 'otra persona'}: puedes unirte desde «Unirme».`,
      stale: 'Hay una copia del mundo más reciente que la tuya en otro equipo: espera a que te llegue (o enciéndelo igualmente desde «Alojamiento»).',
      unwilling: 'Tienes el alojamiento en pausa: actívalo en la pestaña «Alojamiento».',
      syncing: 'Está trayendo el mundo: espera a que termine.',
      nocopy: 'Aún no tienes el mundo: espera a que algún amigo que lo tenga esté conectado.',
      busy: 'El servidor ya está encendido.',
      cooldown: 'Acaba de apagarse o de fallar: espera unos segundos.',
      pending: 'Aún no eres miembro de la sala.',
      off: 'El alojamiento por turnos no está activo en este servidor.'
    }
    return T[r.why] || 'Ahora mismo no se puede alojar.'
  }

  function register(handle) {
    handle('gs:state', () => state())

    handle('gs:pick', async () => {
      const dir = await chooseDir()
      if (!dir) return null
      let analysis
      try { analysis = plan.analyze(dir) } catch (e) { throw new Error('No he podido mirar esa carpeta: ' + (e?.code === 'ENOENT' ? 'ya no existe.' : e?.message || 'error')) }
      gc()
      const pid = hex(8)
      picks.set(pid, { at: Date.now(), analysis })
      return pickView(pid)
    })

    // «Elegir otro archivo»: se añade a las opciones de ESA carpeta (con el diálogo del sistema; la interfaz no puede dar una ruta)
    handle('gs:pickFile', async (_e, pid) => {
      const p = typeof pid === 'string' ? picks.get(pid) : null
      if (!p) throw new Error('Vuelve a elegir la carpeta.')
      const file = await chooseFile(p.analysis.dir)
      if (!file) return pickView(pid)
      const abs = path.resolve(file)
      let kind = plan.classify(path.basename(abs), 0o755, process.platform)
      if (!kind) kind = process.platform === 'win32' ? null : 'exe' // en Linux se puede elegir cualquier archivo: si no lo es de verdad, fallará al arrancar con un mensaje claro
      if (!kind) throw new Error('Ese archivo no sirve para arrancar un servidor (busco .exe, .bat, .cmd o .jar).')
      const rel = path.relative(p.analysis.dir, abs)
      const inside = !rel.startsWith('..') && !path.isAbsolute(rel)
      const c = { rel: inside ? rel.split(path.sep).join('/') : path.basename(abs), abs, kind, score: 1000 }
      p.analysis.candidates = [c, ...p.analysis.candidates.filter((x) => x.abs !== abs)].slice(0, 9)
      return pickView(pid)
    })

    // ── Instalación automática (solo Minecraft): la persona la pide con un botón; Pchat baja el servidor oficial y, si no hay Java que sirva, el de Mojang ──
    handle('gs:versions', async () => {
      try { return await installer.versions() } catch (e) { throw new Error(e instanceof InstallError ? e.message : 'No he podido consultar las versiones de Minecraft.') }
    })

    handle('gs:install', async (_e, o) => {
      if (!o || typeof o !== 'object' || o.game !== 'minecraft' || typeof o.version !== 'string') throw new Error('Datos no válidos.')
      if (installing) throw new Error('Ya se está instalando un servidor.')
      const folder = path.join(baseDir, 'servers', `minecraft-${o.version.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 20)}-${hex(3)}`)
      const ac = new AbortController()
      const cur = installing = { version: o.version, step: 'meta', pct: 1, ac }
      const progress = (p) => { cur.step = p.step; cur.pct = Math.max(cur.pct, Math.min(99, p.pct)); changed() }
      changed()
      try {
        const r = await installer.installServer({ version: o.version, dir: folder, onProgress: progress, signal: ac.signal })
        await installer.ensureJava({
          component: r.component, major: r.major, runtimeDir, onProgress: progress, signal: ac.signal,
          have: () => javart.findJava(r.major, { env, extraDirs: [runtimeDir] }).catch(() => null),
          verify: (f) => javart.probeJava(f, { env })
        })
        const analysis = plan.analyze(folder)
        gc()
        const pid = hex(8)
        picks.set(pid, { at: Date.now(), analysis, installed: { version: o.version } })
        log(`servidores: instalado Minecraft ${o.version} en ${folder}`)
        return await pickView(pid)
      } catch (e) {
        try { require('fs').rmSync(folder, { recursive: true, force: true }) } catch {}
        throw new Error(e instanceof InstallError ? e.message : 'No se pudo instalar: ' + (e?.message || 'error'))
      } finally { installing = null; changed() }
    })
    handle('gs:installCancel', () => { installing?.ac.abort(); return true })

    handle('gs:create', async (_e, o) => {
      if (!o || typeof o !== 'object') throw new Error('Datos no válidos.')
      const roomId = d.getRoomId?.()
      const entry = roomId && entryOf(roomId)
      if (!entry) throw new Error('Abre primero una sala: tu servidor se abre a sus miembros.')
      const p = typeof o.pick === 'string' ? picks.get(o.pick) : null
      if (!p) throw new Error('Vuelve a elegir la carpeta de tu servidor.')
      const cand = Number.isInteger(o.cand) ? p.analysis.candidates[o.cand] : null
      if (!cand) throw new Error('Elige el archivo con el que se arranca el servidor.')
      const args = plan.splitArgs(typeof o.args === 'string' ? o.args : '')
      const rec = {
        name: typeof o.name === 'string' ? o.name : '', dir: p.analysis.dir, file: cand.abs, kind: cand.kind, game: typeof o.game === 'string' ? (o.game || null) : (p.analysis.game?.id ?? null), // sin decir nada, lo que se reconoció en la carpeta
        port: intIn(o.port, 1024, 65535), protos: Array.isArray(o.protos) ? o.protos.filter((x) => x === 'tcp' || x === 'udp') : undefined, args,
        ramMb: intIn(o.ramMb, 512, 65536), maxPlayers: intIn(o.maxPlayers, 1, 100), eula: o.eula === true, offline: typeof o.offline === 'boolean' ? o.offline : undefined,
        room: roomId, open: o.share !== false
      }
      // Escribir argumentos a mano es lo único que la interfaz decide de la orden: se confirma con la ventana del proceso principal, que ella no puede contestar.
      if (args.length && !(await askRun(rec, plan.commandLine({ ...rec, args }, { java: 'java' })))) throw new Error('Cancelado.')
      const v = await host.create(rec)
      log(`servidores: añadido «${v.name}» (${v.gameName}, ${v.kind})`)
      return decorate(v)
    })

    // Un servidor rotativo no se enciende «a la fuerza»: se pide el turno (y si ya lo aloja otro, se dice) y apagarlo pasa el turno.
    handle('gs:start', async (_e, sid) => {
      const i = id(sid)
      if (!i) throw new Error('Datos no válidos.')
      if (host.get(i)?.rot?.on) { const r = rm.play(i, {}); if (!r.ok) throw new Error(rotWhy(r)); return decorate(host.view(i)) }
      return decorate(await host.start(i))
    })
    handle('gs:stop', async (_e, sid) => {
      const i = id(sid)
      if (!i) throw new Error('Datos no válidos.')
      if (host.get(i)?.rot?.on) { await rm.stop(i, { pass: true }); return decorate(host.view(i)) }
      const v = await host.stop(i); return v && decorate(v)
    })
    handle('gs:remove', async (_e, sid, opts) => {
      const i = id(sid)
      if (!i) throw new Error('Datos no válidos.')
      closeShare(i)
      if (host.get(i)?.rot?.on) await rm.off(i).catch(() => {}) // pasa el turno y suelta la última copia antes de quitarlo
      const ok = await host.remove(i) // sus archivos NO se tocan; sus copias (que son de Pchat) solo se borran si la persona lo pide
      if (ok && opts && opts.backups === true) await backups.wipe(i).catch(() => {})
      backupInfo.delete(i); backupMsg.delete(i); lastAuto.delete(i)
      return ok
    })
    handle('gs:logs', (_e, sid, since, run) => {
      const i = id(sid)
      return i ? host.logsSince(i, Number.isInteger(since) ? since : 0, Number.isInteger(run) ? run : null) : { run: 0, next: 0, lines: [], reset: true }
    })
    handle('gs:command', (_e, sid, text) => { const i = needServer(sid); return host.command(i, typeof text === 'string' ? text : '') })
    handle('gs:edit', (_e, sid, patch) => {
      const i = needServer(sid)
      if (!patch || typeof patch !== 'object') throw new Error('Datos no válidos.')
      return decorate(host.edit(i, { ...(typeof patch.name === 'string' ? { name: patch.name } : {}), ...(Number.isInteger(patch.maxPlayers) ? { maxPlayers: patch.maxPlayers } : {}), ...(Number.isInteger(patch.ramMb) ? { ramMb: patch.ramMb } : {}) }))
    })
    handle('gs:policy', (_e, sid, patch) => { const i = needServer(sid); if (!patch || typeof patch !== 'object') throw new Error('Datos no válidos.'); return decorate(host.setPolicy(i, patch)) })
    handle('gs:access', (_e, sid, a) => { const i = needServer(sid); if (!a || typeof a !== 'object') throw new Error('Datos no válidos.'); return decorate(host.setAccess(i, a)) })

    // ── Jugadores y opciones (los juegos que lo permiten) ──
    handle('gs:players', (_e, sid) => host.playersInfo(needServer(sid)))
    handle('gs:player', (_e, sid, action, name) => { const i = needServer(sid); if (typeof action !== 'string' || typeof name !== 'string') throw new Error('Datos no válidos.'); return host.playerAction(i, action, name) })
    handle('gs:options', (_e, sid) => host.options(needServer(sid)))
    handle('gs:optionsSet', (_e, sid, patch) => host.setOptions(needServer(sid), patch))

    // ── Archivos de la carpeta del servidor (solo lectura) y mundos ──
    handle('gs:files', async (_e, sid, rel) => { const i = needServer(sid); try { return await saves.listDir(host.get(i).dir, typeof rel === 'string' ? rel : '') } catch (e) { return wrapFs(e) } })
    handle('gs:fileRead', async (_e, sid, rel) => { const i = needServer(sid); try { return await saves.readText(host.get(i).dir, typeof rel === 'string' ? rel : '') } catch (e) { return wrapFs(e) } })
    handle('gs:worlds', async (_e, sid) => { const i = needServer(sid); const r = host.get(i); return saves.worlds(r.dir, r.game).catch(() => []) })

    // ── Copias de seguridad ──
    handle('gs:backups', async (_e, sid) => { const i = needServer(sid); return { list: await backups.list(i), busy: backups.isBusy(i), msg: backupMsg.get(i) || null } })
    handle('gs:backupCreate', async (_e, sid) => { const i = needServer(sid); try { return await makeBackup(i, 'manual') } catch (e) { return wrapFs(e) } })
    handle('gs:backupDelete', async (_e, sid, name) => { const i = needServer(sid); try { await backups.remove(i, String(name)); await refreshBackupInfo(i); return true } catch (e) { return wrapFs(e) } })
    handle('gs:backupFolder', async (_e, sid) => {
      const i = needServer(sid)
      const dir = backups.folder(i)
      require('fs').mkdirSync(dir, { recursive: true })
      const err = await d.electron.shell.openPath(dir)
      if (err) throw new Error('No se pudo abrir la carpeta: ' + err)
      return true
    })
    handle('gs:backupRestore', async (_e, sid, name) => {
      const i = needServer(sid)
      const rec = host.get(i)
      if (!['stopped', 'error'].includes(host.view(i)?.status)) throw new Error('Apaga el servidor antes de restaurar una copia.')
      let b
      try { b = (await backups.list(i)).find((x) => x.name === name) } catch { b = null }
      if (!b) throw new Error('Esa copia ya no existe.')
      if (!(await askRestore(rec, b))) throw new Error('Cancelado.')
      if (!['stopped', 'error'].includes(host.view(i)?.status)) throw new Error('Apaga el servidor antes de restaurar una copia.') // mientras decidía, lo encendieron
      backupMsg.set(i, { state: 'working', what: 'Restaurando la copia' }); changed()
      try { const r = await backups.restore(rec, name); emit({ kind: 'restored', id: i, name: rec.name }); return { files: r.files } } catch (e) { return wrapFs(e) } finally { backupMsg.delete(i); await refreshBackupInfo(i) }
    })
    // ── Alojamiento rotativo (el mundo viaja entre miembros y lo enciende quien le toca; ver rotmain.js) ──
    handle('gs:rotEnable', async (_e, sid) => decorate(await rm.enable(needServer(sid))))
    handle('gs:rotOff', async (_e, sid) => decorate(await rm.off(needServer(sid))))
    handle('gs:rotWilling', (_e, sid, on) => { rm.setWilling(needServer(sid), on === true); return decorate(host.view(sid)) })
    handle('gs:rotPlay', (_e, sid, o) => { const i = needServer(sid); const r = rm.play(i, { force: o?.force === true }); return { ok: r.ok === true, why: r.why || null, text: r.ok ? null : rotWhy(r) } })
    handle('gs:rotStop', async (_e, sid, o) => { const i = needServer(sid); await rm.stop(i, { pass: o?.pass !== false }); return decorate(host.view(i)) })
    handle('gs:rotJoin', async (_e, o) => {
      if (!o || typeof o !== 'object') throw new Error('Datos no válidos.')
      const p = typeof o.pick === 'string' ? picks.get(o.pick) : null
      if (!p) throw new Error('Vuelve a elegir la carpeta de tu servidor.')
      const cand = Number.isInteger(o.cand) ? p.analysis.candidates[o.cand] : null
      if (!cand) throw new Error('Elige el archivo con el que se arranca el servidor.')
      const v = await rm.join({
        roomId: typeof o.room === 'string' ? o.room : d.getRoomId?.(), sid: o.sid,
        // Lo único que sale de la carpeta que ELIGIÓ la persona; el nombre y el juego los pone el anuncio de la sala
        make: () => ({ dir: p.analysis.dir, file: cand.abs, kind: cand.kind, game: p.analysis.game?.id ?? null, eula: o.eula === true || !!p.analysis.mc?.eula, ramMb: intIn(o.ramMb, 512, 65536), port: intIn(o.port, 1024, 65535) })
      })
      return decorate(v)
    })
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
      const err = await d.electron.shell.openPath(host.get(i).dir)
      if (err) throw new Error('No se pudo abrir la carpeta: ' + err)
      return true
    })
  }

  return {
    host, rot: rm, register, state,
    /** Puertos de los servidores de Pchat: «Jugar juntos» no los ofrece como si fueran de otro programa. */
    managedPorts: () => host.managedPorts(),
    /** ¿Hay algo en marcha que merezca esperar al cerrar Pchat? */
    busy: () => host.list().some((s) => ['running', 'starting', 'stopping'].includes(s.status)),
    reconcileAll,
    /** Al cerrar Pchat: apaga los servidores guardando el mundo. */
    shutdown: async () => { await rm.shutdown().catch(() => {}); clearInterval(timer); clearInterval(backupTimer); clearTimeout(notifyTimer); clearTimeout(logTimer); for (const sid of [...shares.keys()]) closeShare(sid); await host.shutdown({ graceMs: 30_000 }) }
  }
}

module.exports = { createGameMain }
