'use strict'
// Minecraft Java como PLANTILLA local (sin Electron y SIN red): Pchat no descarga el servidor ni Java; la persona trae su `server.jar` (el oficial,
// Paper, Fabric…) y aquí solo se hace lo que es propio de Minecraft:
//  · escribir `eula.txt` si la persona aceptó el EULA (y solo entonces),
//  · fijar en `server.properties` lo que Pchat necesita en CADA arranque —escuchar solo en 127.0.0.1 en el puerto elegido, sin consola remota
//    y, si la persona lo pide, cuentas no premium— y conservar todo lo demás tal cual,
//  · entender la consola (cuándo está listo, quién entra y sale, por qué falla) y preguntarle cuánta gente hay («Server List Ping»).
const fs = require('fs')
const net = require('net')
const path = require('path')

const EULA_URL = 'https://aka.ms/MinecraftEULA'

/** `server.properties` con lo que fija Pchat (el resto lo conserva tal cual: la persona puede tocarlo). */
function writeProperties(dir, { port, maxPlayers, motd, offline }) {
  const file = path.join(dir, 'server.properties')
  const keep = new Map()
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^([^#=\s][^=]*)=(.*)$/.exec(line)
      if (m) keep.set(m[1].trim(), m[2])
    }
  } catch {}
  // Lo que Pchat fija SIEMPRE (al arrancar se reescribe): solo escucha en este equipo, en el puerto elegido.
  keep.set('server-ip', '127.0.0.1')
  keep.set('server-port', String(port))
  keep.set('query.port', String(port))
  keep.set('enable-query', 'false')
  keep.set('enable-rcon', 'false') // no se abre ninguna consola remota
  if (typeof offline === 'boolean') keep.set('online-mode', String(!offline)) // «no premium» = sin comprobar las cuentas con Mojang
  if (!keep.has('max-players') || maxPlayers) keep.set('max-players', String(maxPlayers || 10))
  if (motd && !keep.has('motd')) keep.set('motd', String(motd).replace(/[\r\n\\]/g, ' ').slice(0, 60))
  const out = ['# Pchat fija server-ip, server-port, rcon y online-mode en cada arranque; el resto es tuyo.', ...[...keep].map(([k, v]) => `${k}=${v}`)].join('\n') + '\n'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, out)
}

/** ¿La carpeta ya tiene el EULA aceptado (porque la persona lo hizo antes, a mano)? */
function eulaAccepted(dir) {
  try { return /^\s*eula\s*=\s*true\s*$/im.test(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8').slice(0, 4096)) } catch { return false }
}

/** Antes de cada arranque: el EULA (solo si la persona lo aceptó) y la configuración. */
function before(rec, { dir }) {
  if (rec.eula === true) fs.writeFileSync(path.join(dir, 'eula.txt'), '# Aceptado por la persona al crear el servidor en Pchat: ' + EULA_URL + '\neula=true\n')
  else if (!eulaAccepted(dir)) throw new Error('Hay que aceptar el EULA de Minecraft para tener un servidor.')
  writeProperties(dir, { port: rec.port, maxPlayers: rec.maxPlayers, motd: rec.name, offline: typeof rec.offline === 'boolean' ? rec.offline : undefined })
}

/** Una línea de la consola del servidor → qué ha pasado (null si no es nada que interese). */
function parseLine(line) {
  const s = String(line || '')
  if (/\]: Done \([\d.,]+s\)!/.test(s)) return { e: 'ready' }
  if (/\]: Stopping (the )?server/.test(s)) return { e: 'stopping' }
  let m = /\]: ([A-Za-z0-9_]{1,16}) joined the game/.exec(s)
  if (m) return { e: 'join', name: m[1] }
  m = /\]: ([A-Za-z0-9_]{1,16}) left the game/.exec(s)
  if (m) return { e: 'leave', name: m[1] }
  if (/\]: Failed to start the minecraft server|\]: Perhaps a server is already running on that port|FAILED TO BIND TO PORT/.test(s)) return { e: 'failed', why: 'port' }
  if (/You need to agree to the EULA/.test(s)) return { e: 'failed', why: 'eula' }
  m = /(?:class file version|compiled by a more recent version of the Java Runtime).*?(\d{2})\.0/.exec(s)
  if (m) return { e: 'failed', why: 'java', java: Number(m[1]) - 44 }
  if (/UnsupportedClassVersionError/.test(s)) return { e: 'failed', why: 'java' }
  if (/OutOfMemoryError/.test(s)) return { e: 'failed', why: 'memory' }
  return null
}

const varint = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x) } while (n); return Buffer.from(b) }
const pkt = (payload) => Buffer.concat([varint(payload.length), payload])

/** «Server List Ping» de Minecraft contra una dirección local: jugadores conectados, máximo y versión. Devuelve null si no contesta. */
function ping(port, { host = '127.0.0.1', timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    let buf = Buffer.alloc(0)
    let done = false
    const end = (v) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(v) }
    const t = setTimeout(() => end(null), timeoutMs)
    s.on('error', () => end(null))
    s.on('close', () => end(null))
    s.on('connect', () => {
      const hs = Buffer.concat([varint(0), varint(767), varint(Buffer.byteLength(host)), Buffer.from(host), Buffer.from([(port >> 8) & 0xff, port & 0xff]), varint(1)])
      s.write(Buffer.concat([pkt(hs), pkt(varint(0))]))
    })
    s.on('data', (c) => {
      buf = Buffer.concat([buf, c])
      try {
        let o = 0
        const rd = () => { let r = 0; let sh = 0; for (;;) { if (o >= buf.length) throw new Error('corto'); const b = buf[o++]; r |= (b & 0x7f) << sh; if (!(b & 0x80)) return r; sh += 7; if (sh > 35) throw new Error('largo') } }
        const len = rd()
        const start = o
        if (buf.length - start < len) return // aún no está entero
        if (rd() !== 0) return end(null)
        const sl = rd()
        const json = JSON.parse(buf.subarray(o, o + sl).toString('utf8'))
        end({ online: Number(json?.players?.online) || 0, max: Number(json?.players?.max) || 0, version: String(json?.version?.name || '').slice(0, 40) })
      } catch (e) { if (e.message !== 'corto') end(null) }
    })
  })
}

module.exports = { id: 'minecraft', eulaUrl: EULA_URL, before, eulaAccepted, parseLine, ping, writeProperties }
