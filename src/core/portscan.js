'use strict'
// Qué puertos están a la escucha en ESTE equipo (TCP y UDP), para que «Jugar juntos» reconozca solo el servidor que la persona ya tiene
// abierto. Solo mira, no abre nada ni manda nada a ningún sitio.
//   Linux:   /proc/net/{tcp,tcp6,udp,udp6} (sin ejecutar programas)
//   Windows: `netstat -an` (la columna de estado sale traducida al idioma del sistema, así que no se lee: un TCP está a la
//            escucha cuando su dirección remota es «:0»)
// Cada puerto sale con su «alcance»: `any` (todas las direcciones), `loopback` (solo este equipo) u `other` (una dirección concreta de la
// red: desde 127.0.0.1 no se llega). Las funciones `parse*` son puras para poder probarlas con ejemplos reales.
const fs = require('fs')
const { execFile } = require('child_process')

const MAX_ENTRIES = 4000 // una máquina con miles de conexiones no atasca nada

/** Alcance de una dirección IPv4 escrita en hexadecimal de /proc/net (orden de bytes de la máquina: 0100007F = 127.0.0.1). */
function scopeV4(hex8) {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex8)) return 'other'
  if (/^0{8}$/.test(hex8)) return 'any'
  return hex8.slice(6, 8).toUpperCase() === '7F' ? 'loopback' : 'other'
}

/** …y de una IPv6 (cuatro palabras de 32 bits, cada una en el orden de bytes de la máquina). */
function scopeV6(hex32) {
  if (!/^[0-9A-Fa-f]{32}$/.test(hex32)) return 'other'
  if (/^0{32}$/.test(hex32)) return 'any' // «::»: en la práctica acepta también IPv4
  if (hex32.toUpperCase() === '00000000000000000000000001000000') return 'loopback' // ::1
  if (/^0{16}FFFF0000/i.test(hex32)) return scopeV4(hex32.slice(24)) // IPv4 dentro de IPv6 (::ffff:a.b.c.d)
  return 'other'
}

/**
 * @param {string} text contenido de /proc/net/tcp, tcp6, udp o udp6
 * @param {'tcp'|'udp'} proto
 * @param {boolean} v6
 * @returns {Array<{proto:string, port:number, scope:string}>}
 */
function parseProcNet(text, proto, v6) {
  const out = []
  const lines = String(text || '').split('\n').slice(1)
  for (const line of lines) {
    if (out.length >= MAX_ENTRIES) break
    const f = line.trim().split(/\s+/)
    if (f.length < 4) continue
    const [addr, port] = String(f[1]).split(':')
    const rem = String(f[2])
    const st = String(f[3]).toUpperCase()
    if (proto === 'tcp' ? st !== '0A' : st !== '07') continue // TCP: LISTEN · UDP: enlazado sin conexión
    if (proto === 'udp' && !/^0+:0+$/.test(rem)) continue // un UDP «conectado» a alguien no es un servidor
    const n = parseInt(port, 16)
    if (!Number.isInteger(n) || n < 1 || n > 65535) continue
    out.push({ proto, port: n, scope: v6 ? scopeV6(addr) : scopeV4(addr) })
  }
  return out
}

/** Alcance de una dirección tal como la escribe netstat de Windows (`0.0.0.0`, `[::]`, `127.0.0.1`, `[fe80::1%12]`…). */
function scopeText(a) {
  const x = String(a).replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (x === '0.0.0.0' || x === '::' || x === '*') return 'any'
  if (/^127\./.test(x) || x === '::1' || x === '::ffff:127.0.0.1') return 'loopback'
  return 'other'
}

/**
 * @param {string} text salida de `netstat -an`
 * @param {'tcp'|'udp'} proto
 */
function parseNetstat(text, proto) {
  const out = []
  const word = proto === 'tcp' ? 'TCP' : 'UDP'
  for (const line of String(text || '').split('\n')) {
    if (out.length >= MAX_ENTRIES) break
    const f = line.trim().split(/\s+/)
    if (f[0] !== word || f.length < 3) continue
    const m = /^(.*):(\d+)$/.exec(f[1])
    if (!m) continue
    const port = Number(m[2])
    if (!(port >= 1 && port <= 65535)) continue
    if (proto === 'tcp') {
      const r = /^(.*):(\d+)$/.exec(f[2])
      if (!r || Number(r[2]) !== 0) continue // con un remoto de verdad es una conexión, no un servidor
    } else if (f[2] !== '*:*') continue
    out.push({ proto, port, scope: scopeText(m[1]) })
  }
  return out
}

const runFile = (cmd, args) => new Promise((resolve) => {
  try {
    execFile(cmd, args, { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => resolve(err ? '' : String(stdout)))
  } catch { resolve('') }
})

const dedupe = (list) => {
  // si un mismo puerto sale con varios alcances (IPv4 e IPv6), se queda el más abierto: any > loopback > other
  const rank = { any: 3, loopback: 2, other: 1 }
  const m = new Map()
  for (const e of list) {
    const k = `${e.proto}:${e.port}`
    const cur = m.get(k)
    if (!cur || rank[e.scope] > rank[cur.scope]) m.set(k, e)
  }
  return [...m.values()].sort((a, b) => a.port - b.port || (a.proto < b.proto ? -1 : 1))
}

/**
 * Lo que escucha este equipo ahora. Nunca lanza: si no se puede mirar (otro sistema, sin permiso), `supported` es false y la lista, vacía.
 * @param {{platform?:string, readFile?:(p:string)=>Promise<string>, run?:(cmd:string,args:string[])=>Promise<string>}} [o]
 * @returns {Promise<{supported:boolean, list:Array<{proto:string, port:number, scope:string}>}>}
 */
async function listening(o = {}) {
  const platform = o.platform || process.platform
  const readFile = o.readFile || ((p) => fs.promises.readFile(p, 'utf8'))
  const run = o.run || runFile
  try {
    if (platform === 'linux') {
      const files = [['tcp', false], ['tcp6', true], ['udp', false], ['udp6', true]]
      const texts = await Promise.all(files.map(([f]) => readFile('/proc/net/' + f).catch(() => null)))
      if (texts.every((t) => t === null)) return { supported: false, list: [] }
      const all = []
      files.forEach(([f, v6], i) => { if (texts[i] !== null) all.push(...parseProcNet(texts[i], f.startsWith('tcp') ? 'tcp' : 'udp', v6)) })
      return { supported: true, list: dedupe(all) }
    }
    if (platform === 'win32') {
      const text = await run('netstat', ['-an']) // una sola llamada: trae TCP y UDP, de IPv4 y de IPv6
      if (!text) return { supported: false, list: [] }
      return { supported: true, list: dedupe([...parseNetstat(text, 'tcp'), ...parseNetstat(text, 'udp')]) }
    }
  } catch { /* se trata como no soportado */ }
  return { supported: false, list: [] }
}

module.exports = { listening, parseProcNet, parseNetstat, scopeV4, scopeV6, scopeText }
