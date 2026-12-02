'use strict'
// Muestreo de lo holgado que va el equipo, para la calidad automática (renderer/perflogic.js). Sin Electron: se prueba con dobles.
// Mide el uso del procesador de TODO el sistema entre dos llamadas seguidas y la memoria que queda disponible. No mira procesos ni
// programas de nadie, y nada de esto sale del equipo.
const fs = require('fs')
const os = require('os')

/** Memoria disponible (0..1): en Linux «MemAvailable» (la libre sola engaña: la caché también se puede soltar); en el resto, la libre. */
function memFree(o = {}) {
  const osm = o.os || os
  const platform = o.platform || process.platform
  if (platform === 'linux') {
    try {
      const txt = (o.readFile || ((f) => fs.readFileSync(f, 'utf8')))('/proc/meminfo')
      const a = /MemAvailable:\s+(\d+)/.exec(txt); const t = /MemTotal:\s+(\d+)/.exec(txt)
      if (a && t && Number(t[1]) > 0) return Math.min(1, Number(a[1]) / Number(t[1]))
    } catch {}
  }
  const total = osm.totalmem()
  return total > 0 ? Math.min(1, osm.freemem() / total) : null
}

function createSampler(o = {}) {
  const osm = o.os || os
  const snap = () => {
    let idle = 0; let total = 0
    for (const c of osm.cpus()) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq }
    return { idle, total }
  }
  let prev = snap()
  return {
    /** { cpu: uso del procesador desde la muestra anterior (0..1, null si no hay datos), memFree: memoria disponible (0..1) } */
    sample() {
      const cur = snap()
      const dt = cur.total - prev.total; const di = cur.idle - prev.idle
      prev = cur
      const cpu = dt > 0 ? Math.min(1, Math.max(0, 1 - di / dt)) : null
      return { cpu, memFree: memFree(o) }
    }
  }
}

module.exports = { createSampler, memFree }
