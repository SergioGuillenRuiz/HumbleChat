#!/usr/bin/env node
'use strict'
// Sonda con Minecraft DE VERDAD (no entra en `verify`: necesita internet y baja ~50 MB de Mojang, y ~50 MB de Java si hace falta).
// Usa el mismo código de producción (GameHost + proveedor de Minecraft + descargas con huella) SIN Electron y SIN ventanas:
//   node scripts/game-live.js --dir=/ruta/de/pruebas [--sin-java-del-sistema] [--version=1.21.4] [--ram=1024] [--conservar]
// Comprueba: descarga con huella sha1, Java (el del sistema o el oficial de Adoptium), arranque real, «Server List Ping» contra el
// servidor, apagado con `stop` guardando el mundo y que el puerto solo escucha en 127.0.0.1.
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { GameHost } = require('../src/core/gamehost')
const mc = require('../src/core/games/minecraft')
const J = require('../src/core/javart')

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const flag = (k) => process.argv.includes(`--${k}`)
const dir = path.resolve(arg('dir', path.join(os.tmpdir(), 'pchat-game-live')))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let fails = 0
const ok = (m) => console.log('  ✔', m)
const bad = (m) => { fails++; console.log('  ✘', m) }
const check = (c, m) => (c ? ok(m) : bad(m))
const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`

async function until(fn, ms, what) {
  const t = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('tiempo agotado: ' + what); await sleep(500) }
}

;(async () => {
  console.log(`Sonda de servidores de juego (carpeta ${dir})`)
  fs.mkdirSync(dir, { recursive: true })
  if (!dir.includes('humblechat-ci') && !dir.includes('pchat-game-live') && !flag('fuera')) throw new Error('Por seguridad solo trabajo dentro de una carpeta «humblechat-ci» o «pchat-game-live» (o pasa --fuera).')
  const env = { ...process.env }
  if (flag('sin-java-del-sistema')) { delete env.JAVA_HOME; delete env.HUMBLECHAT_JAVA; env.PATH = arg('path', path.dirname(process.execPath)) } // solo node (y lo que se indique): Java debe bajarse
  const have = await J.findJava(17, { runtimesDir: path.join(dir, 'gameservers', 'runtimes'), env })
  console.log(have ? `  Java ya disponible: ${have.file} (versión ${have.major}, ${have.source})` : '  No hay Java: se descargará el oficial (Adoptium)')

  // 1) lo que dice Mojang
  const v = await mc.versions()
  check(/^\d+\.\d+/.test(v.latest) && v.list.length > 20, `Mojang: última versión estable ${v.latest} y ${v.list.length} versiones`)
  const want = arg('version', 'latest')
  const info = await mc.resolve(want)
  check(/^[0-9a-f]{40}$/.test(info.sha1) && info.size > 10e6 && info.java >= 17, `servidor ${info.id}: ${(info.size / 1048576).toFixed(0)} MB, sha1 ${info.sha1.slice(0, 8)}…, pide Java ${info.java}`)

  // 2) crear y encender con el gestor real
  const steps = []
  const host = new GameHost({ dir: path.join(dir, 'gameservers'), providers: { minecraft: mc }, env, log: (m) => console.log('   [gestor]', m) })
  host.on('change', (id) => { const s = host.view(id); const k = s.status + ':' + (s.step || ''); if (steps.at(-1) !== k) { steps.push(k); console.log(`   (${el()}) ${s.status}${s.step ? ' · ' + s.step : ''}${s.progress ? ' ' + Math.round((s.progress.done / s.progress.total) * 100) + ' %' : ''}`) } })
  const v0 = await host.create({ game: 'minecraft', name: 'Sonda de Pchat', eula: true, version: want, ramMb: Number(arg('ram', 1536)), maxPlayers: 4 })
  const id = v0.id
  try {
    await until(() => ['running', 'error'].includes(host.view(id).status), 12 * 60_000, 'preparar y arrancar')
    const run = host.view(id)
    if (run.status === 'error') throw new Error('el servidor no arrancó: ' + run.error + '\n' + host.logs(id).slice(-15).join('\n'))
    ok(`servidor ${run.version} encendido en ${el()}, puerto ${run.port}`)
    const jar = path.join(dir, 'gameservers', 'servers', id, 'server.jar')
    check(fs.existsSync(jar) && fs.statSync(jar).size === info.size, 'server.jar descargado con el tamaño oficial')
    const props = fs.readFileSync(path.join(dir, 'gameservers', 'servers', id, 'server.properties'), 'utf8')
    check(/^server-ip=127\.0\.0\.1$/m.test(props) && /^enable-rcon=false$/m.test(props), 'server.properties: solo 127.0.0.1 y sin consola remota')

    // 3) lo que dice el servidor de verdad
    const p = await until(() => mc.ping(run.port), 20_000, 'Server List Ping')
    check(p.max === 4 && p.online === 0 && /\d/.test(p.version), `Server List Ping: ${p.online}/${p.max} jugadores, versión ${p.version}`)
    check(await new Promise((r) => { const s = net.connect({ host: '127.0.0.1', port: run.port }); s.on('connect', () => { s.destroy(); r(true) }); s.on('error', () => r(false)) }), 'acepta conexiones en 127.0.0.1')
    const nics = Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4')
    if (nics[0]) check(await new Promise((r) => { const s = net.connect({ host: nics[0].address, port: run.port, timeout: 1500 }); s.on('connect', () => { s.destroy(); r(false) }); s.on('error', () => r(true)); s.on('timeout', () => { s.destroy(); r(true) }) }), `NO acepta conexiones por la IP de la red (${nics[0].address}): solo en este equipo`)
    check(host.logs(id).some((l) => /Done \(/.test(l)), 'la consola dijo «Done» (ready detectado por el registro)')

    // 4) apagar guardando
    const t1 = Date.now()
    const done = await host.stop(id)
    check(done.status === 'stopped' && !done.error, `apagado con «stop» en ${((Date.now() - t1) / 1000).toFixed(1)} s`)
    check(host.logs(id).some((l) => /Stopping (the )?server|Saving/.test(l)), 'el servidor se paró ordenadamente (guardó el mundo)')
    check(fs.existsSync(path.join(dir, 'gameservers', 'servers', id, 'world')), 'el mundo está en disco')
    check(await new Promise((r) => { const s = net.connect({ host: '127.0.0.1', port: run.port }); s.on('connect', () => { s.destroy(); r(false) }); s.on('error', () => r(true)) }), 'el puerto queda libre')

    // 5) encender otra vez (sin descargar nada)
    const t2 = Date.now()
    await host.start(id)
    await until(() => ['running', 'error'].includes(host.view(id).status), 3 * 60_000, 'segundo arranque')
    check(host.view(id).status === 'running', `segundo arranque sin descargas en ${((Date.now() - t2) / 1000).toFixed(0)} s`)
    await host.stop(id)
  } finally {
    await host.shutdown().catch(() => {})
    if (!flag('conservar')) await host.remove(id).catch(() => {})
  }
  console.log(fails ? `\n${fails} COMPROBACIONES FALLARON` : '\nTODO BIEN')
  process.exit(fails ? 1 : 0)
})().catch((e) => { console.error('\n✘', e.message); process.exit(1) })
