'use strict'
// Minecraft Java: el servidor OFICIAL de Mojang (sin mods ni terceros). Sin Electron.
//  · Versiones y descarga: solo servidores de Mojang, por HTTPS, con la huella sha1 que da el propio manifiesto (`download.js` la exige).
//  · Escucha SOLO en 127.0.0.1 (`server-ip`): los amigos llegan por el túnel de Pchat y la gente de fuera ni lo ve en la red.
//  · El EULA de Mojang lo acepta la persona de forma explícita al crear el servidor: sin eso no se escribe `eula=true`.
const fs = require('fs')
const net = require('net')
const path = require('path')
const { download, fetchJson } = require('../download')

const ALLOW = ['launchermeta.mojang.com', 'piston-meta.mojang.com', 'piston-data.mojang.com']
const MANIFEST = 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json'
const DEFAULT_PORT = 25565
const EULA_URL = 'https://aka.ms/MinecraftEULA'

const isVersion = (v) => typeof v === 'string' && /^[0-9A-Za-z._ -]{1,32}$/.test(v)

/** Lista de versiones (solo las estables) y cuál es la última. */
async function versions({ getJson = fetchJson, signal } = {}) {
  const m = await getJson(MANIFEST, { allowHost: ALLOW, signal })
  const list = (Array.isArray(m?.versions) ? m.versions : []).filter((v) => v?.type === 'release' && isVersion(v.id) && typeof v.url === 'string')
  const latest = m?.latest?.release
  if (!list.length || !isVersion(latest)) throw new Error('No he podido ver las versiones de Minecraft.')
  return { latest, list: list.map((v) => ({ id: v.id, url: v.url })) }
}

/** Qué hay que bajar de una versión: el servidor, su huella, su tamaño y qué Java pide. */
async function resolve(version, { getJson = fetchJson, signal } = {}) {
  const v = await versions({ getJson, signal })
  const id = version && version !== 'latest' ? version : v.latest
  const entry = v.list.find((x) => x.id === id)
  if (!entry) throw new Error(`La versión ${id} de Minecraft no existe o no es una versión estable.`)
  const meta = await getJson(entry.url, { allowHost: ALLOW, signal })
  const srv = meta?.downloads?.server
  if (!srv || typeof srv.url !== 'string' || !/^[0-9a-f]{40}$/i.test(srv.sha1 || '') || !Number.isInteger(srv.size)) throw new Error(`Mojang no ofrece servidor para la versión ${id}.`)
  const java = Number(meta?.javaVersion?.majorVersion)
  return { id, url: srv.url, sha1: srv.sha1.toLowerCase(), size: srv.size, java: Number.isInteger(java) && java >= 8 && java <= 99 ? java : 17 }
}

/** `server.properties` con lo que fija Pchat (el resto lo conserva tal cual: la persona puede tocarlo). */
function writeProperties(dir, { port, maxPlayers, motd }) {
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
  if (!keep.has('max-players') || maxPlayers) keep.set('max-players', String(maxPlayers || 10))
  if (motd) keep.set('motd', String(motd).replace(/[\r\n\\]/g, ' ').slice(0, 60))
  const out = ['# Escrito por Pchat: server-ip, server-port y rcon se fijan en cada arranque.', ...[...keep].map(([k, v]) => `${k}=${v}`)].join('\n') + '\n'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, out)
}

/** Deja listo el servidor: baja el jar (si falta) y escribe el EULA y la configuración. */
async function prepare(server, { dir, onStep, signal, dl = download, getJson = fetchJson }) {
  if (server.eula !== true) throw new Error('Hay que aceptar el EULA de Minecraft para tener un servidor.') // antes de bajar nada
  fs.mkdirSync(dir, { recursive: true })
  const jar = path.join(dir, 'server.jar')
  const info = await resolve(server.version, { getJson, signal })
  if (!fs.existsSync(jar) || server.jarVersion !== info.id) {
    onStep?.({ step: 'game', version: info.id })
    await dl(info.url, jar, { allowHost: ALLOW, sha1: info.sha1, size: info.size, maxBytes: 200 * 1024 * 1024, signal, onProgress: (done, total) => onStep?.({ step: 'game', done, total, version: info.id }) })
  }
  fs.writeFileSync(path.join(dir, 'eula.txt'), '# Aceptado por la persona al crear el servidor en Pchat: ' + EULA_URL + '\neula=true\n')
  return { version: info.id, java: info.java }
}

/** Cómo se lanza. `-Xmx` limita la memoria; `nogui` = sin ventana. */
function launch(server, { java, dir }) {
  const ram = Math.max(512, Math.min(65536, Math.round(server.ramMb || 2048)))
  writeProperties(dir, { port: server.port, maxPlayers: server.maxPlayers, motd: server.name })
  return { cmd: java, args: [`-Xms${Math.min(ram, 1024)}M`, `-Xmx${ram}M`, '-jar', 'server.jar', 'nogui'], cwd: dir }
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

module.exports = {
  id: 'minecraft', name: 'Minecraft', defaultPort: DEFAULT_PORT, protos: ['tcp'], eulaUrl: EULA_URL,
  tip: 'En Minecraft: Multijugador → Añadir servidor → escribe «localhost» como dirección.',
  versions, resolve, prepare, launch, parseLine, ping, writeProperties, isVersion, ALLOW
}
