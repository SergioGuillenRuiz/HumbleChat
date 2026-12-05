'use strict'
// Alojamiento rotativo — el cableado de la aplicación: junta la rotación de cada servidor (src/core/hostrot.js, que no sabe de Electron) con el
// gestor de servidores (gamehost.js), las copias (gamebackups.js) y las ventanas de confirmación propias de Pchat.
//
// QUÉ ES: un servidor de juego (Minecraft, Terraria o Factorio) que no vive en un solo equipo. Cada miembro que lo acepta guarda una copia del
// mundo y, cuando le toca, Pchat enciende el servidor en SU equipo y lo abre a la sala; si se desconecta, otro lo toma. Mientras alguien lo aloja
// hace copias periódicas del mundo para los demás; al apagarlo hace la última y pasa el turno (ver hostlease.js, worldsync.js y hostrot.js).
//
// SEGURIDAD (no la aflojes):
//  · Nada de esto ocurre por sorpresa. Para ser candidato la persona acepta UNA vez con una ventana propia de Pchat (`consent`): ahí se le dice que
//    su carpeta recibirá el mundo (antes de cambiar nada se guarda una copia «previa») y que se encenderá y se abrirá a la sala cuando le toque.
//    Quien lo crea acepta que otros reciban su mundo. Esa aceptación es la que marca `consented` (abrir a la sala) en el registro: ningún IPC
//    puede escribirla ni escribir `rot` (el registro rotativo solo lo toca este archivo por `host.setRot`).
//  · La carpeta y el archivo de arranque los elige la persona con el diálogo del sistema (gamemain.js); lo que viaja es SOLO el mundo
//    (worldsync.js: nunca programas, guiones ni enlaces, con validación estricta de cada ruta).
//  · Quien aloja es de confianza: mientras lo hace puede ver y cambiar el mundo, igual que el dueño de cualquier servidor. Eso se dice en la ventana.
//  · Un servidor rotativo no lo encienden la programación horaria, el apagado por vacío ni el reinicio automático (gamehost.js lo respeta): lo
//    decide el turno; encenderlo «a mano» pasa por `play`.
const path = require('path')
const crypto = require('crypto')
const { Rotation } = require('../core/hostrot')
const W = require('../core/worldsync')
const { BackupError } = require('../core/gamebackups')
const { safeLabel } = require('../core/rcproto')

const STATUS = { running: 'running', starting: 'starting', stopping: 'stopping', error: 'error' }
const SHUTDOWN_MS = 12_000 // al cerrar Pchat: lo máximo que se espera a que los candidatos traigan la última copia

/**
 * @param {object} d
 * @param {import('../core/gamehost').GameHost} d.host
 * @param {Record<string, any>} d.hooks plantillas de juego (para congelar el guardado al copiar en caliente)
 * @param {import('../core/gamebackups').Backups} d.backups
 * @param {{ask:(spec:object) => Promise<{ok:boolean}>}} d.consent
 * @param {() => Array<{room:{id:string,name:string}, node:import('../core/node').ChatNode}>} d.getEntries
 * @param {(ev:object) => void} d.emit manda un aviso a la interfaz
 * @param {() => void} d.changed
 * @param {(sid:string) => Promise<any>} d.reconcile abre o cierra el servidor a la sala (gamemain.js)
 * @param {(m:string) => void} [d.log]
 * @param {object} [d.lease] plazos del turno (solo pruebas: acortar)
 */
function createRotMain(d) {
  const { host, hooks, backups, consent } = d
  const log = d.log || (() => {})
  const rots = new Map() // id del servidor → { rot, node, sid }
  const wired = new WeakSet() // nodos a cuyos avisos ya estoy suscrito
  const entryOf = (roomId) => d.getEntries().find((e) => e.room.id === roomId) || null

  // ───────────── Lo que la rotación necesita del sistema ─────────────
  function localFor(sid) {
    const rec0 = host.get(sid)
    const launch = path.relative(rec0.dir, rec0.file).split(path.sep).join('/')
    return {
      get root() { return host.get(sid)?.dir || null },
      game: rec0.game,
      launchRel: launch && !launch.startsWith('..') ? launch : path.basename(rec0.file), // nunca se escribe encima del archivo que arranca el servidor
      status() { const s = host.view(sid)?.status; return STATUS[s] || 'stopped' },
      start: () => host.start(sid),
      stop: () => host.stop(sid),
      /** El juego congela el guardado (o lo fuerza) mientras `fn` copia el mundo, y se descongela SIEMPRE al acabar. */
      async hot(fn) {
        const snap = hooks[host.get(sid)?.game]?.SNAPSHOT
        if (!snap) throw new Error('Este juego no sabe guardar en caliente: no se puede copiar con el servidor encendido.')
        if (snap.off) host.command(sid, snap.off)
        host.command(sid, snap.flush)
        await host.waitLog(sid, snap.done, 8000)
        try { return await fn() } finally { if (snap.on) { try { host.command(sid, snap.on) } catch {} } }
      },
      /** La copia «previa» de lo que hay antes de que llegue un mundo nuevo (sin nada que guardar aún, se sigue). */
      async backup(why) {
        const rec = host.get(sid)
        if (!rec) return
        try { await backups.create(rec, { kind: why === 'previa' ? 'previa' : 'auto' }) } catch (e) { if (!(e instanceof BackupError)) throw e }
      },
      load() { const r = host.get(sid)?.rot; return r ? { gen: r.gen, ver: r.ver, willing: r.willing, applying: r.applying } : {} },
      save(patch) {
        const p = {}
        if ('gen' in patch) p.gen = patch.gen
        if ('ver' in patch) p.ver = patch.ver
        if ('willing' in patch) p.willing = patch.willing
        if ('applying' in patch) p.applying = patch.applying
        if (host.get(sid)) host.setRot(sid, p)
      }
    }
  }

  // ───────────── Vida de cada rotación ─────────────
  function wire(node) {
    if (wired.has(node)) return
    wired.add(node)
    node.on('rot', (ev) => {
      d.changed()
      if (!ev || typeof ev !== 'object') return
      const rec = [...host.recs.values()].find((r) => r.rot?.sid === ev.sid)
      if (!rec) return
      if (['hosting', 'conflict', 'released', 'synced', 'error'].includes(ev.kind)) d.emit({ kind: 'rot', what: ev.kind, id: rec.id, name: rec.name, pass: ev.pass, error: typeof ev.error === 'string' ? ev.error.slice(0, 200) : undefined })
    })
  }

  function startRot(id, entry) {
    const rec = host.get(id)
    if (!rec?.rot?.on || !W.supported(rec.game)) return
    wire(entry.node)
    const rot = new Rotation(entry.node.rot, { sid: rec.rot.sid, origin: rec.rot.origin, game: rec.game, name: rec.name, local: localFor(id), lease: d.lease })
    rots.set(id, { rot, node: entry.node, sid: rec.rot.sid })
    rot.start()
    log(`servidores: «${rec.name}» en alojamiento rotativo (${rec.rot.origin ? 'creador' : 'candidato'})`)
  }

  function stopRot(id) {
    const cur = rots.get(id)
    if (!cur) return
    rots.delete(id)
    try { cur.rot.stop() } catch {}
  }

  /** Deja cada rotación como debe estar: viva si el servidor es rotativo y su sala está abierta; parada si no. */
  function reconcileAll() {
    for (const rec of host.recs.values()) {
      const cur = rots.get(rec.id)
      if (!rec.rot?.on) { if (cur) stopRot(rec.id); continue }
      const entry = entryOf(rec.room)
      if (!entry) { if (cur) stopRot(rec.id); continue }
      if (cur && (cur.node !== entry.node || cur.sid !== rec.rot.sid)) stopRot(rec.id)
      if (!rots.has(rec.id)) startRot(rec.id, entry)
    }
    for (const id of [...rots.keys()]) if (!host.get(id)) stopRot(id)
  }
  const timer = setInterval(reconcileAll, 3000)
  timer.unref?.()
  host.on('removed', (id) => stopRot(id))

  // ───────────── Ventanas de confirmación (una sola vez por servidor) ─────────────
  async function askEnable(rec, roomName) {
    const r = await consent.ask({
      icon: 'server', title: 'Alojar por turnos',
      question: `¿Que la sala aloje «${safeLabel(rec.name, 40) || 'tu servidor'}» por turnos?`,
      chip: `${rec.game || 'Servidor'} · ${safeLabel(roomName, 30)}`,
      lead: 'Quien lo acepte guardará una copia de tu mundo y, cuando esté conectado, podrá encenderlo en su equipo para que juguéis aunque tú no estés.',
      points: [
        { k: 'ok', t: 'Solo viaja el mundo y sus listas: ni el programa del servidor ni tus archivos.' },
        { k: 'ok', t: 'Cada amigo tiene que aceptarlo antes en su equipo.' },
        { k: 'info', t: 'Quien lo aloje en cada momento puede ver y cambiar el mundo: ofrécelo solo a gente de confianza.' }
      ],
      details: [
        'Tu servidor se abrirá a toda la sala mientras lo alojes tú, y cuando te toque se encenderá solo.',
        'Si dos personas lo encienden a la vez (por ejemplo, tras un corte de red), gana una de ellas y la otra se apaga; lo que hubiera de más se guarda como copia «previa».',
        'Puedes dejar de alojarlo por turnos cuando quieras: el servidor y tu mundo siguen siendo tuyos.'
      ],
      confirm: 'Activar', cancel: 'Ahora no'
    })
    return r.ok === true
  }

  async function askJoin(k, roomName, folder) {
    const r = await consent.ask({
      icon: 'server', title: 'Poder alojar un servidor',
      question: `¿Poder alojar «${safeLabel(k.name, 40) || 'el servidor'}» cuando te toque?`,
      chip: `${k.game} · ${safeLabel(roomName, 30)}`,
      lead: `Pchat guardará en «${safeLabel(folder, 40)}» el mundo de ${(k.from && k.from[0]?.name && safeLabel(k.from[0].name, 30)) || 'tus amigos'} y, cuando esté conectado y te toque, encenderá el servidor en tu equipo y lo abrirá a la sala.`,
      points: [
        { k: 'warn', t: 'El mundo que haya ahora en esa carpeta se sustituye; antes se guarda una copia «previa» por si quieres recuperarlo.' },
        { k: 'ok', t: 'Solo se copia el mundo: nunca programas ni archivos fuera de la partida.' },
        { k: 'info', t: 'Mientras lo alojes, la sala podrá conectarse a tu equipo a través de Pchat (nadie ve tu IP).' }
      ],
      details: [
        'Si tu equipo está apagado o sin Pchat, el turno pasa a otra persona. Puedes dejar de ser candidato cuando quieras.',
        'Si no quieres que se encienda solo, puedes pausarlo y dejar solo la copia del mundo.'
      ],
      confirm: 'Poder alojarlo', cancel: 'Ahora no'
    })
    return r.ok === true
  }

  // ───────────── Acciones de la persona (las llama gamemain desde sus IPC, ya validadas) ─────────────
  const need = (sid) => { const rec = host.get(sid); if (!rec) throw new Error('Ese servidor ya no existe.'); return rec }

  /** El creador activa el alojamiento rotativo de un servidor suyo. */
  async function enable(sid) {
    const rec = need(sid)
    if (rec.rot?.on) return host.view(sid)
    if (!['stopped', 'error'].includes(host.view(sid)?.status)) throw new Error('Apaga primero el servidor: con el alojamiento por turnos se enciende solo cuando le toca a alguien conectado.')
    if (!W.supported(rec.game)) throw new Error('Por ahora solo se puede repartir el mundo de Minecraft, Terraria y Factorio.')
    const entry = entryOf(rec.room)
    if (!entry) throw new Error('Abre primero la sala de este servidor.')
    if (!(await askEnable(rec, entry.room.name))) throw new Error('Cancelado.')
    if (!host.get(sid)) throw new Error('Ese servidor ya no existe.')
    host.mark(sid, { open: true, consented: true }) // la ventana de arriba ya cubre abrirlo a la sala
    host.setAccess(sid, { mode: 'all', allow: [] })
    host.setRot(sid, { sid: crypto.randomBytes(16).toString('hex'), on: true, origin: true, willing: true })
    reconcileAll()
    d.changed()
    return host.view(sid)
  }

  /**
   * Un miembro pasa a ser candidato de un servidor rotativo que anuncia la sala: `make(known)` (gamemain.js) devuelve lo que `host.create` necesita
   * a partir de la carpeta que ELIGIÓ la persona. Aquí se comprueba que existe el anuncio y que es el mismo juego.
   */
  async function join({ roomId, sid, make }) {
    const entry = entryOf(roomId)
    if (!entry) throw new Error('Abre primero la sala.')
    if (typeof sid !== 'string' || !/^[0-9a-f]{32}$/.test(sid)) throw new Error('Datos no válidos.')
    const known = entry.node.rot.snapshot().known.find((k) => k.sid === sid)
    if (!known) throw new Error('Ese servidor ya no está anunciado en la sala: pídele a quien lo creó que lo tenga conectado.')
    if ([...host.recs.values()].some((r) => r.rot?.sid === sid)) throw new Error('Ya puedes alojar ese servidor.')
    if (!W.supported(known.game)) throw new Error('Ese juego no se puede repartir.')
    const spec = await make(known)
    if (!spec || spec.game !== known.game) throw new Error(`Esa carpeta no parece de ${known.game === 'minecraft' ? 'Minecraft' : known.game === 'terraria' ? 'Terraria' : 'Factorio'}: elige la carpeta de ese servidor.`)
    if (!(await askJoin(known, entry.room.name, path.basename(spec.dir)))) throw new Error('Cancelado.')
    if (!entryOf(roomId)) throw new Error('La sala ya no está abierta.')
    const v = await host.create({ ...spec, name: known.name, room: roomId, open: true, start: false })
    host.mark(v.id, { open: true, consented: true })
    host.setRot(v.id, { sid, on: true, origin: false, willing: true })
    reconcileAll()
    d.changed()
    return host.view(v.id)
  }

  /** Dejar el alojamiento rotativo: si lo aloja esta persona, pasa el turno y guarda la última copia. El servidor y su mundo siguen siendo suyos. */
  async function off(sid) {
    need(sid)
    const cur = rots.get(sid)
    if (cur) { try { await cur.rot.shutdown({ waitMs: SHUTDOWN_MS }) } catch {} }
    stopRot(sid)
    if (host.get(sid)) host.setRot(sid, null)
    d.changed()
    return host.view(sid)
  }

  function setWilling(sid, on) { need(sid); const cur = rots.get(sid); if (!cur) throw new Error('El alojamiento rotativo no está activo.'); cur.rot.setWilling(on === true); return status(sid) }

  /** «Encender para jugar»: pide el turno (si lo apagaron para todos, antes avisa de que alguien quiere jugar). */
  function play(sid, { force = false } = {}) {
    need(sid)
    const cur = rots.get(sid)
    if (!cur) return { ok: false, why: 'off' }
    const st = cur.rot.status()
    if (st.stopped) cur.rot.askUp()
    const r = cur.rot.takeTurn({ force: force === true })
    return { ...r, holderName: r.holder ? cur.rot.hub.nameOf(r.holder) : undefined }
  }

  /** «Apagar»: pasa el turno (otro lo enciende) o, con `pass:false`, lo apaga para todos hasta que alguien lo pida. */
  async function stop(sid, { pass = true } = {}) {
    need(sid)
    const cur = rots.get(sid)
    if (!cur) return false
    return cur.rot.relinquish({ pass: pass !== false })
  }

  /** Lo que ve la interfaz de un servidor rotativo (nada de rutas ni de claves). */
  function status(sid) {
    const cur = rots.get(sid)
    const rec = host.get(sid)
    if (!rec?.rot?.on) return null
    if (!cur) return { on: true, running: false, origin: rec.rot.origin, willing: rec.rot.willing, noroom: !entryOf(rec.room) }
    const s = cur.rot.status()
    return {
      on: true, running: true, origin: s.origin, willing: s.willing, mode: s.mode, holder: s.holder, holderName: s.holderName, mine: s.holder === cur.node.id, alive: s.alive,
      stopped: s.stopped, hosting: s.hosting, behind: s.behind, nocopy: s.nocopy, canHost: s.canHost, why: s.why, note: s.note, applying: s.applying, size: s.size, lastSnap: s.lastSnap, cooldown: s.cooldown,
      ver: { gen: s.ver.gen, seq: s.ver.seq }, best: { gen: s.best.gen, seq: s.best.seq },
      cands: s.cands.map((c) => ({ id: c.id, name: c.name, ok: c.ok, behind: c.behind, holder: c.holder })),
      sync: s.sync ? { state: s.sync.state, bytes: s.sync.bytes, total: s.sync.total, fromName: s.sync.fromName } : null
    }
  }

  /** Servidores rotativos que anuncian las salas abiertas y que esta persona aún no puede alojar. */
  function known() {
    const out = []
    for (const e of d.getEntries()) {
      let snap
      try { snap = e.node.rot.snapshot() } catch { continue }
      for (const k of snap.known) {
        if ([...host.recs.values()].some((r) => r.rot?.sid === k.sid)) continue
        out.push({ room: e.room.id, roomName: e.room.name, sid: k.sid, game: k.game, name: k.name, size: k.size, files: k.files, from: k.from.map((f) => ({ id: f.id, name: f.name })) })
      }
    }
    return out
  }

  /** Al cerrar Pchat: pasa el turno y espera (poco) a que los demás traigan la última copia. */
  async function shutdown() {
    clearInterval(timer)
    await Promise.all([...rots.values()].map((c) => c.rot.shutdown({ waitMs: SHUTDOWN_MS }).catch(() => {})))
    for (const id of [...rots.keys()]) stopRot(id)
  }

  return { enable, join, off, setWilling, play, stop, status, known, reconcileAll, shutdown, has: (sid) => rots.has(sid), get: (sid) => rots.get(sid)?.rot || null }
}

module.exports = { createRotMain }
