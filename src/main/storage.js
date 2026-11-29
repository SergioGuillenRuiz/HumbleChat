'use strict'
// Espacio para lo que no es texto (fotos, archivos): un presupuesto FIJO de 5 GB por equipo, compartido entre todas las salas.
// El texto se guarda siempre (ocupa casi nada). Al pasarse del presupuesto se borra en local lo que lleva más tiempo sin abrirse;
// el mensaje, su nombre y su miniatura se quedan, y el original se vuelve a pedir a los demás cuando alguien lo abre.
// Nunca se libera: lo de los mensajes fijados ni los avatares.
const BUDGET = 5 * 1024 * 1024 * 1024
const TARGET = 0.8 // se libera hasta este porcentaje del presupuesto
const AUTO_LIMIT = 0.85 // por encima de esto no se bajan adjuntos solos

/**
 * Qué borrar (pura, para probarla). `files`: { key, bytes, used, keep }. Devuelve las claves a borrar, de la menos usada a la más.
 */
function plan(files, { budget = BUDGET, target = TARGET } = {}) {
  let total = files.reduce((a, f) => a + f.bytes, 0)
  if (total <= budget) return []
  const goal = budget * target
  const out = []
  for (const f of files.filter((x) => !x.keep).sort((a, b) => a.used - b.used)) {
    if (total <= goal) break
    out.push(f.key)
    total -= f.bytes
  }
  return out
}

function createStorage({ hub, budget = BUDGET, onChange = () => {} }) {
  const s = { budget, used: 0, over: false }

  const gather = () => {
    const files = []
    for (const e of hub.all()) {
      const keep = e.node.protectedBlobs()
      for (const f of e.node.blobs.list()) files.push({ key: { entry: e, h: f.h }, bytes: f.bytes, used: f.used, keep: keep.has(f.h), room: e.room.id })
    }
    return files
  }

  /** Cuánto ocupa lo que no es texto, en total y por sala. */
  s.info = () => {
    const files = gather()
    const rooms = new Map()
    for (const f of files) rooms.set(f.room, (rooms.get(f.room) || 0) + f.bytes)
    s.used = files.reduce((a, f) => a + f.bytes, 0)
    s.over = s.used > budget * AUTO_LIMIT
    return { used: s.used, budget, rooms: hub.all().map((e) => ({ id: e.room.id, name: e.room.name, bytes: rooms.get(e.room.id) || 0 })) }
  }

  /** Libera lo necesario. `target` en bytes para forzar (botón «Liberar espacio»). */
  s.sweep = (goalBytes = null) => {
    const files = gather()
    const total = files.reduce((a, f) => a + f.bytes, 0)
    const victims = goalBytes === null ? plan(files, { budget }) : plan(files, { budget: goalBytes / TARGET, target: TARGET })
    let freed = 0
    for (const k of victims) freed += k.entry.node.blobs.remove(k.h)
    s.used = total - freed
    s.over = s.used > budget * AUTO_LIMIT
    if (freed) onChange()
    return freed
  }

  s.start = () => {
    const tick = () => { try { s.sweep() } catch {} }
    s.t1 = setTimeout(tick, 20000)
    s.t2 = setInterval(tick, 5 * 60 * 1000)
    s.t1.unref?.(); s.t2.unref?.()
  }
  s.stop = () => { clearTimeout(s.t1); clearInterval(s.t2) }
  return s
}

module.exports = { createStorage, plan, BUDGET }
