'use strict'
// Servidores de juego FALSOS, solo para pruebas (HUMBLECHAT_FAKE_GAME=1). Hacen lo mismo que el juego sin necesitar Java ni el juego: un proceso de
// Node que escucha en 127.0.0.1, habla como la consola del juego (Minecraft, Terraria o Factorio: mismas líneas de entrada y salida de jugadores,
// mismas órdenes) y contesta a un «STATUS» con cuánta gente hay. Así las pruebas ejercitan el gestor, el cableado y la interfaz de verdad
// (procesos reales, puertos reales). Las plantillas son las REALES (configuración, lectura de la consola, opciones, listas): lo único falso es el programa.
const fs = require('fs')
const net = require('net')
const path = require('path')
const mc = require('./minecraft')
const terraria = require('./terraria')
const factorio = require('./factorio')

// Se ejecuta con `node archivo.js` (o con Electron como Node): argumentos = puerto, milisegundos de arranque y estilo del juego.
const SCRIPT = `
const net = require('net'), rl = require('readline'), fs = require('fs')
const port = +process.argv[2], boot = +process.argv[3] || 400, style = process.argv[4] || 'minecraft'
const pad = (n) => String(n).padStart(2, '0')
const stamp = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) }
const ts = () => new Date().toTimeString().slice(0, 8)
const out = (s) => process.stdout.write((style === 'minecraft' ? '[' + ts() + '] [Server thread/INFO]: ' : style === 'terraria' ? ': ' : '') + s + '\\n')
const joinLine = (n) => style === 'terraria' ? n + ' has joined.' : style === 'factorio' ? stamp() + ' [JOIN] ' + n + ' joined the game' : n + ' joined the game'
const leaveLine = (n) => style === 'terraria' ? n + ' has left.' : style === 'factorio' ? stamp() + ' [LEAVE] ' + n + ' left the game' : n + ' left the game'
const who = new Map()
const srv = net.createServer((c) => {
  let name = null
  c.setEncoding('utf8')
  let buf = ''
  c.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (l === 'STATUS') { c.write('STATUS ' + who.size + ' 10\\n'); continue }
      const m = /^hello (.{1,20})$/.exec(l)
      if (m && !name) { name = m[1]; who.set(c, name); out(joinLine(name)); c.write('WELCOME ' + name + '\\n'); continue }
      c.write('ECHO ' + l + '\\n')
    }
  })
  c.on('close', () => { if (name) { who.delete(c); out(leaveLine(name)) } })
  c.on('error', () => {})
})
srv.on('error', (e) => { out('FAILED TO BIND TO PORT! ' + e.code); process.exit(1) })
const stop = () => { srv.close(); for (const c of who.keys()) c.destroy(); setTimeout(() => process.exit(0), 150) }
const ready = () => out(style === 'terraria' ? 'Server started' : style === 'factorio' ? '   0.123 Info ServerMultiplayerManager.cpp:123: Hosting game at IP ADDR:({0.0.0.0:' + port + '})' : 'Done (' + (boot / 1000).toFixed(3) + 's)! For help, type "help"')
out(style === 'minecraft' ? 'Starting minecraft server version fake' : 'Starting fake ' + style + ' server')
srv.listen(port, '127.0.0.1', () => setTimeout(ready, boot))
const byName = (n) => { for (const [c, w] of who) if (w === n) return c; return null }
const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return [] } }
const wr = (f, a) => fs.writeFileSync(f, JSON.stringify(a))
const nameOf = (x) => typeof x === 'string' ? x : x && x.username
const addTo = (f, n) => { const a = rd(f); if (!a.map(nameOf).includes(n)) a.push(n); wr(f, a) }
const delFrom = (f, n) => wr(f, rd(f).filter((x) => nameOf(x) !== n))
if (style === 'factorio') process.on('SIGINT', () => { out('Received SIGINT, shutting down'); stop() })
rl.createInterface({ input: process.stdin }).on('line', (l) => {
  const cmd = l.trim()
  const [verb, ...rest] = cmd.split(/\\s+/)
  const arg = rest.join(' ')
  if (style === 'terraria') {
    if (cmd === 'exit') { out('Saving world...'); out('World saved.'); stop(); return }
    if (cmd === 'save') { out('Saving world...'); setTimeout(() => out('World saved.'), 30); return }
    if (verb === 'playing') { out(who.size ? [...who.values()].join(', ') : 'No players connected.'); return }
    if (verb === 'kick' || verb === 'ban') { const c = byName(arg); if (c) { out(arg + ' was ' + (verb === 'kick' ? 'kicked' : 'banned') + '.'); c.destroy() } else out('Player not found.'); return }
    if (['dawn', 'noon', 'dusk', 'midnight', 'say', 'motd', 'password'].includes(verb)) { out('Executed ' + cmd); return }
    if (cmd) out('Invalid command.')
    return
  }
  if (style === 'factorio') {
    if (cmd === '/save') { out('Saving to _autosave1 (non-blocking)'); setTimeout(() => out('Saving finished'), 30); return }
    if (cmd === '/players online') { out('Online players (' + who.size + '):' + [...who.values()].map((n) => ' ' + n + ' (online)').join('')); return }
    if (verb === '/kick') { const c = byName(rest[0]); if (c) { out(rest[0] + ' was kicked.'); c.destroy() } else out('Player ' + rest[0] + ' not found.'); return }
    if (verb === '/ban') { addTo('server-banlist.json', rest[0]); const c = byName(rest[0]); if (c) c.destroy(); out(rest[0] + ' was banned.'); return }
    if (verb === '/unban') { delFrom('server-banlist.json', rest[0]); out(rest[0] + ' was unbanned.'); return }
    if (verb === '/promote') { addTo('server-adminlist.json', rest[0]); out(rest[0] + ' was promoted to admin.'); return }
    if (verb === '/demote') { delFrom('server-adminlist.json', rest[0]); out(rest[0] + ' was demoted.'); return }
    if (cmd) out('Unknown command.')
    return
  }
  if (cmd === 'stop') { out('Stopping the server'); stop(); return }
  if (verb === 'list') { out('There are ' + who.size + ' of a max of 10 players online: ' + [...who.values()].join(', ')); return }
  if (verb === 'say') { out('[Server] ' + arg); return }
  if (cmd === 'save-all' || cmd === 'save-all flush') { out('Saved the game'); return }
  if (cmd === 'save-off') { out('Automatic saving is now disabled'); return }
  if (cmd === 'save-on') { out('Automatic saving is now enabled'); return }
  if (verb === 'kick') { const c = byName(arg); if (c) { out('Kicked ' + arg + ': Kicked by an operator'); c.destroy() } else out('No player was found'); return }
  if (['ban', 'pardon', 'op', 'deop', 'whitelist', 'time', 'weather', 'difficulty'].includes(verb)) { out('Executed ' + cmd); return }
  if (cmd) out('Unknown or incomplete command, see below for error')
})
`

/** `STATUS` → jugadores conectados ahora al servidor falso. */
function ping(port, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    let buf = ''
    const t = setTimeout(() => { s.destroy(); resolve(null) }, timeoutMs)
    s.on('connect', () => s.write('STATUS\n'))
    s.on('data', (d) => {
      buf += d
      const m = /STATUS (\d+) (\d+)/.exec(buf)
      if (m) { clearTimeout(t); s.destroy(); resolve({ online: Number(m[1]), max: Number(m[2]), version: 'fake' }) }
    })
    s.on('error', () => { clearTimeout(t); resolve(null) })
  })
}

/** El mismo gancho que la plantilla real, pero arrancando el servidor falso (del estilo de ese juego) en vez del programa de la persona. */
function fakeOf(real, style, extra = {}) {
  return {
    ...real, ...extra,
    launch(rec, { dir }) {
      const file = path.join(dir, 'fake-server.js') // en un archivo (y no con `-e`): así no hay nada que escapar en la línea de órdenes de Windows
      fs.writeFileSync(file, SCRIPT)
      return { cmd: process.execPath, args: [file, String(rec.port), String(Number(process.env.HUMBLECHAT_FAKE_GAME_BOOT_MS) || 400), style], cwd: dir, env: { ELECTRON_RUN_AS_NODE: '1' } }
    }
  }
}

/** Sustituye a Minecraft en las pruebas (HUMBLECHAT_FAKE_GAME=1): mismas reglas de EULA y configuración, pero arranca el servidor falso en vez de Java. */
module.exports = {
  ...fakeOf(mc, 'minecraft', { ping, SCRIPT }),
  terraria: fakeOf(terraria, 'terraria'),
  factorio: fakeOf(factorio, 'factorio')
}
