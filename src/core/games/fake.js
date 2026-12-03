'use strict'
// Servidor de juego FALSO, solo para pruebas (HUMBLECHAT_FAKE_GAME=1). Hace lo mismo que Minecraft sin necesitar Java ni el juego:
// un proceso de Node que escucha en 127.0.0.1, habla como la consola de Minecraft («Done», «joined the game», `stop`) y contesta a un
// «STATUS» con cuánta gente hay. Así las pruebas ejercitan el gestor, el cableado y la interfaz de verdad (procesos reales, puertos reales).
const fs = require('fs')
const net = require('net')
const path = require('path')
const mc = require('./minecraft')

// Se ejecuta con `node archivo.js` (o con Electron como Node): argumentos = puerto y milisegundos de arranque.
const SCRIPT = `
const net = require('net'), rl = require('readline')
const port = +process.argv[2], boot = +process.argv[3] || 400
const ts = () => new Date().toTimeString().slice(0, 8)
const out = (s) => process.stdout.write('[' + ts() + '] [Server thread/INFO]: ' + s + '\\n')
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
      const m = /^hello (\\w{1,16})$/.exec(l)
      if (m && !name) { name = m[1]; who.set(c, name); out(name + ' joined the game'); c.write('WELCOME ' + name + '\\n'); continue }
      c.write('ECHO ' + l + '\\n')
    }
  })
  c.on('close', () => { if (name) { who.delete(c); out(name + ' left the game') } })
  c.on('error', () => {})
})
srv.on('error', (e) => { out('FAILED TO BIND TO PORT! ' + e.code); process.exit(1) })
out('Starting minecraft server version fake')
srv.listen(port, '127.0.0.1', () => setTimeout(() => out('Done (' + (boot / 1000).toFixed(3) + 's)! For help, type "help"'), boot))
rl.createInterface({ input: process.stdin }).on('line', (l) => {
  if (l.trim() === 'stop') { out('Stopping the server'); srv.close(); for (const c of who.keys()) c.destroy(); setTimeout(() => process.exit(0), 150) }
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

/** Sustituye a Minecraft en las pruebas (HUMBLECHAT_FAKE_GAME=1): mismas reglas de EULA y configuración, pero arranca el servidor falso en vez de Java. */
module.exports = {
  id: 'minecraft', eulaUrl: mc.eulaUrl, parseLine: mc.parseLine, ping, SCRIPT,
  before: mc.before, eulaAccepted: mc.eulaAccepted,
  launch(rec, { dir }) {
    const file = path.join(dir, 'fake-server.js') // en un archivo (y no con `-e`): así no hay nada que escapar en la línea de órdenes de Windows
    fs.writeFileSync(file, SCRIPT)
    return { cmd: process.execPath, args: [file, String(rec.port), String(Number(process.env.HUMBLECHAT_FAKE_GAME_BOOT_MS) || 400)], cwd: dir, env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
}
