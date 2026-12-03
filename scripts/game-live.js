#!/usr/bin/env node
'use strict'
// Sonda con Minecraft DE VERDAD (no entra en `verify`: necesita Java y un cliente de Minecraft instalado en el equipo; NO descarga nada).
// Usa el mismo código de producción (análisis de la carpeta + GameHost + túnel de puertos entre dos nodos) SIN Electron:
//   node scripts/game-live.js --dir=/ruta/humblechat-ci/prueba --cliente=~/.battly/versions/26.2 [--sin-cliente] [--ram=1536] [--conservar]
//   node scripts/game-live.js --dir=… --servidor=/carpeta/de/mi/servidor [--sin-cliente]
// Sin `--servidor`, monta una carpeta de servidor con los archivos del propio cliente (el .jar del cliente trae el servidor dedicado:
// `net.minecraft.server.Main`) y un `start.sh`, que es lo que tendría una persona. Después:
//   1) Pchat analiza la carpeta, la crea y la enciende (script, sin shell propio, con `online-mode=false` para cuentas no premium);
//   2) «Server List Ping» y comprobación de que solo escucha en 127.0.0.1;
//   3) dos nodos de Pchat (DHT local): el anfitrión comparte el puerto y el amigo lo usa por el túnel;
//   4) el CLIENTE REAL (Battly / cualquier launcher: su versión, sus librerías y su Java) entra por la dirección del túnel con una cuenta
//      no premium; se comprueba en la consola del servidor que «joined the game» y que Pchat lo cuenta como jugador;
//   5) apagado con `stop` (guarda el mundo), puerto libre y segundo arranque.
// Con --sin-cliente se salta el punto 4 (y el 3 si no hay nada que enseñar). Se abre una ventana del juego unos segundos.
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFileSync } = require('child_process')
const { GameHost } = require('../src/core/gamehost')
const mc = require('../src/core/games/minecraft')
const plan = require('../src/core/gameplan')
const J = require('../src/core/javart')

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const flag = (k) => process.argv.includes(`--${k}`)
const home = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p)
const dir = path.resolve(home(arg('dir', path.join(os.tmpdir(), 'pchat-game-live'))))
const clientDir = arg('cliente') ? path.resolve(home(arg('cliente'))) : null
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let fails = 0
const ok = (m) => console.log('  ✔', m)
const bad = (m) => { fails++; console.log('  ✘', m) }
const check = (c, m) => (c ? ok(m) : bad(m))
const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(0)} s`

async function until(fn, ms, what) {
  const t = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('tiempo agotado: ' + what); await sleep(400) }
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }); s.on('error', reject) })
const canConnect = (host, port, timeout = 1500) => new Promise((r) => { const s = net.connect({ host, port, timeout }); s.on('connect', () => { s.destroy(); r(true) }); s.on('error', () => r(false)); s.on('timeout', () => { s.destroy(); r(false) }) })

// ───────────── lo que trae el cliente (versión de Mojang ya instalada por el launcher) ─────────────
const ruleOk = (rules) => {
  if (!Array.isArray(rules)) return true
  let allowed = false
  for (const r of rules) {
    if (r.features) continue
    if (r.os && r.os.name && r.os.name !== (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux')) continue
    allowed = r.action === 'allow'
  }
  return allowed
}

/** Todo lo que hace falta para lanzar el cliente tal cual lo dejó su launcher: versión, librerías, assets y Java. */
function clientInfo(vdir) {
  const id = path.basename(vdir)
  const j = JSON.parse(fs.readFileSync(path.join(vdir, id + '.json'), 'utf8'))
  const root = path.dirname(path.dirname(vdir)) // …/.battly (versions/<id> → raíz)
  const libs = j.libraries.filter((l) => ruleOk(l.rules)).map((l) => path.join(root, 'libraries', l.downloads?.artifact?.path || '')).filter((f) => fs.existsSync(f) && fs.statSync(f).isFile())
  const jar = path.join(vdir, id + '.jar')
  if (!fs.existsSync(jar)) throw new Error('No encuentro ' + jar)
  let java = arg('java-cliente')
  if (!java) {
    try {
      const rt = path.join(root, 'runtime')
      for (const d of fs.readdirSync(rt)) { const f = path.join(rt, d, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'); if (fs.existsSync(f)) { java = f; break } }
    } catch {}
  }
  return { id, json: j, root, libs, jar, java: java || 'java', natives: path.join(vdir, 'natives') }
}

/** Monta la carpeta de un servidor de verdad con los archivos del cliente (sin descargar nada) y devuelve su ruta. */
function buildServerFolder(info, ramMb) {
  const srv = path.join(dir, 'servidor')
  fs.mkdirSync(srv, { recursive: true })
  const cp = [info.jar, ...info.libs].join(path.delimiter)
  const sh = `#!/bin/sh\n# Servidor de Minecraft ${info.id} (el servidor dedicado va dentro del .jar del cliente)\nexec java -Xmx${ramMb}M -cp "${cp}" net.minecraft.server.Main --nogui\n`
  fs.writeFileSync(path.join(srv, 'start.sh'), sh, { mode: 0o755 })
  if (!fs.existsSync(path.join(srv, 'server.properties'))) fs.writeFileSync(path.join(srv, 'server.properties'), 'motd=Servidor de prueba de Pchat\n')
  return srv
}

/** La orden con la que un launcher lanza el cliente, entrando directo a un servidor (`--quickPlayMultiplayer`). Cuenta no premium: nombre y token falso. */
function clientCommand(info, { gameDir, name, address }) {
  const j = info.json
  const vars = {
    auth_player_name: name, version_name: info.id, game_directory: gameDir, assets_root: path.join(info.root, 'assets'), assets_index_name: j.assets || j.assetIndex?.id,
    auth_uuid: crypto.createHash('md5').update('OfflinePlayer:' + name).digest('hex'), auth_access_token: '0', clientid: '', auth_xuid: '', version_type: 'release', user_type: 'legacy'
  }
  Object.assign(vars, { natives_directory: info.natives, launcher_name: 'pchat-prueba', launcher_version: '1', classpath: [...info.libs, info.jar].join(path.delimiter) })
  const sub = (s) => String(s).replace(/\$\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : ''))
  const game = []
  for (const a of j.arguments?.game || []) if (typeof a === 'string') game.push(sub(a))
  game.push('--quickPlayMultiplayer', address)
  // los argumentos de la JVM tal cual los pide la versión (como hace un launcher), no un subconjunto inventado
  const jvm = []
  for (const a of j.arguments?.jvm || []) {
    if (typeof a === 'string') jvm.push(sub(a))
    else if (a && ruleOk(a.rules)) jvm.push(...[].concat(a.value).map(sub))
  }
  const args = ['-Xmx1536M', ...(arg('cliente-jvm') ? arg('cliente-jvm').split(' ') : []), ...jvm, j.mainClass, ...game]
  return { cmd: info.java, args }
}

;(async () => {
  console.log(`Sonda de servidores de juego (carpeta de trabajo ${dir})`)
  if (!dir.includes('humblechat-ci') && !dir.includes('pchat-game-live') && !flag('fuera')) throw new Error('Por seguridad solo trabajo dentro de una carpeta «humblechat-ci» o «pchat-game-live» (o pasa --fuera).')
  fs.mkdirSync(dir, { recursive: true })
  const ram = Number(arg('ram', 1536))
  const env = { ...process.env }
  const info = clientDir ? clientInfo(clientDir) : null
  const have = await J.findJava(8, { env })
  console.log(have ? `  Java en el equipo: ${have.file} (versión ${have.major}, ${have.source})` : '  No hay Java en el equipo (el servidor de Minecraft lo necesita)')
  if (info) console.log(`  Cliente: Minecraft ${info.id}, ${info.libs.length} librerías, Java ${info.java}`)

  // 1) la carpeta del servidor y lo que Pchat entiende de ella
  if (!arg('servidor') && !info) throw new Error('Pasa --cliente=<carpeta de la versión> o --servidor=<carpeta>')
  const folder = arg('servidor') ? path.resolve(home(arg('servidor'))) : buildServerFolder(info, ram)
  const a = plan.analyze(folder)
  check(a.game?.id === 'minecraft', `Pchat reconoce Minecraft en la carpeta (${a.game?.name || 'nada'})`)
  check(a.candidates.length > 0, `y propone con qué arrancarlo: ${a.candidates.map((c) => c.rel).join(', ')}`)
  const cand = a.candidates[0]
  const port = await freePort()

  // 2) crear y encender con el gestor real
  const host = new GameHost({ dir: path.join(dir, 'gameservers'), hooks: { minecraft: mc }, env, log: () => {} })
  const states = []
  host.on('change', (id) => { const s = host.view(id).status; if (states.at(-1) !== s) { states.push(s); console.log(`   (${el()}) ${s}`) } })
  const v0 = await host.create({
    name: 'Sonda de Pchat', game: 'minecraft', dir: folder, file: cand.abs, kind: cand.kind, port, protos: ['tcp'],
    eula: true, offline: true, ramMb: ram, maxPlayers: 4
  })
  const id = v0.id
  let clientProc = null
  const nodes = []
  try {
    await until(() => ['running', 'error'].includes(host.view(id).status), 6 * 60_000, 'arrancar')
    const run = host.view(id)
    if (run.status === 'error') throw new Error('el servidor no arrancó: ' + run.error + '\n' + host.logs(id).slice(-15).join('\n'))
    ok(`servidor encendido en ${el()}, puerto ${run.port}${run.note ? ' (' + run.note + ')' : ''}`)
    const props = fs.readFileSync(path.join(folder, 'server.properties'), 'utf8')
    check(/^server-ip=127\.0\.0\.1$/m.test(props) && /^enable-rcon=false$/m.test(props) && /^online-mode=false$/m.test(props), 'server.properties: solo 127.0.0.1, sin consola remota y sin exigir cuenta premium')
    check(fs.readFileSync(path.join(folder, 'eula.txt'), 'utf8').includes('eula=true'), 'eula.txt escrito solo porque la persona lo aceptó')
    check(host.logs(id).some((l) => /Done \(/.test(l)), 'la consola dijo «Done» (preparado detectado por el registro)')

    // 3) lo que dice el servidor de verdad
    const p = await until(() => mc.ping(run.port), 20_000, 'Server List Ping')
    check(p.max === 4 && p.online === 0 && /\d/.test(String(p.version)), `Server List Ping: ${p.online}/${p.max} jugadores, versión ${p.version}`)
    check(await canConnect('127.0.0.1', run.port), 'acepta conexiones en 127.0.0.1')
    const nics = Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4')
    if (nics[0]) check(!(await canConnect(nics[0].address, run.port)), `NO acepta conexiones por la IP de la red (${nics[0].address}): solo en este equipo`)

    // 4) dos nodos de Pchat: Ana comparte el puerto y Beto entra por el túnel con el cliente de verdad
    if (!flag('sin-cliente') && info) {
      const createTestnet = require('hyperdht/testnet')
      const { ChatNode } = require('../src/core/node')
      const testnet = await createTestnet(3)
      const key = crypto.randomBytes(32).toString('hex')
      for (let i = 0; i < 2; i++) {
        const n = new ChatNode({ dir: fs.mkdtempSync(path.join(dir, 'nodo-')), groupKey: key, dht: testnet.createNode(), rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
        await n.start()
        nodes.push(n)
      }
      nodes.testnet = testnet
      const [ana, beto] = nodes
      await until(() => ana.peers.has(beto.id) && beto.peers.has(ana.id), 40_000, 'Ana y Beto se ven')
      const [share] = await ana.ports.create({ port: run.port, protos: ['tcp'], all: true, name: 'Sonda de Pchat' }, { confirmed: true })
      await until(() => [...beto.ports.offers.values()].some((o) => o.hostId === ana.id), 20_000, 'Beto recibe la oferta')
      const used = await beto.ports.use(ana.id, share.id, {})
      ok(`el amigo usa el túnel: 127.0.0.1:${used.port} (el servidor de Ana está en ${run.port})`)

      const name = 'PchatTest'
      const gameDir = path.join(dir, 'cliente')
      fs.mkdirSync(gameDir, { recursive: true })
      const cmd = clientCommand(info, { gameDir, name, address: `127.0.0.1:${used.port}` })
      console.log(`   (${el()}) lanzando el cliente real (${info.id}) contra 127.0.0.1:${used.port}… se abrirá una ventana del juego unos segundos`)
      // Una carpeta de juego NUEVA abre la bienvenida de accesibilidad y, mientras esté abierta, el cliente no entra a ningún servidor
      // (medido en una captura de la ventana). Un launcher o una persona que ya abrió el juego una vez lo tiene descartado en options.txt.
      const optFile = path.join(gameDir, 'options.txt')
      if (!fs.existsSync(optFile)) {
        let worldVersion = null
        try { worldVersion = JSON.parse(execFileSync('unzip', ['-p', info.jar, 'version.json'], { encoding: 'utf8', timeout: 10_000 })).world_version } catch {}
        if (worldVersion) fs.writeFileSync(optFile, `version:${worldVersion}\nonboardAccessibility:false\ntutorialStep:none\nskipMultiplayerWarning:true\njoinedFirstServer:true\n`)
        else console.log('  (aviso: no pude leer la versión de datos del cliente; saldrá la bienvenida de Minecraft y habrá que pulsar «Continuar»)')
      }
      const logFile = fs.openSync(path.join(dir, 'cliente.log'), 'w')
      // `--cliente-env=A=1,-B` pone A=1 y quita B SOLO para el cliente (p. ej. `-WAYLAND_DISPLAY` para forzar X11)
      const cenv = { ...env }
      for (const kv of (arg('cliente-env') || '').split(',').filter(Boolean)) { if (kv[0] === '-') delete cenv[kv.slice(1)]; else { const i = kv.indexOf('='); cenv[kv.slice(0, i)] = kv.slice(i + 1) } }
      clientProc = spawn(cmd.cmd, cmd.args, { cwd: gameDir, stdio: ['ignore', logFile, logFile], detached: process.platform !== 'win32', env: cenv })
      let exited = null
      clientProc.on('exit', (c, s) => { exited = { c, s } })
      const joined = await until(() => {
        if (exited) throw new Error(`el cliente se cerró (${JSON.stringify(exited)}): mira ${path.join(dir, 'cliente.log')}\n` + fs.readFileSync(path.join(dir, 'cliente.log'), 'utf8').split('\n').slice(-12).join('\n'))
        return host.logs(id).some((l) => new RegExp(`${name} joined the game`).test(l))
      }, 4 * 60_000, `que ${name} entre al servidor`).then(() => true, (e) => { bad(String(e.message).split('\n')[0]); console.log(String(e.message).split('\n').slice(1).join('\n')); return false })
      if (joined) {
        ok(`el cliente real entró por el túnel (${el()}): «${name} joined the game»`)
        const seen = await until(() => host.view(id).players.includes(name), 15_000, 'Pchat cuenta al jugador').then(() => true, () => false)
        check(seen, `Pchat lo cuenta como jugador (${host.view(id).online}/${host.view(id).max}: ${host.view(id).players.join(', ')})`)
        const pj = await mc.ping(run.port)
        check(pj && pj.online === 1, `y el «Server List Ping» también ve 1 jugador (${pj ? pj.online : '—'})`)
        await sleep(2500) // que se quede dentro un momento (se carga el mundo, llegan los chunks)
        check(!exited, 'sigue dentro (no lo expulsa el servidor)')
      }
      try { process.platform === 'win32' ? clientProc.kill() : process.kill(-clientProc.pid, 'SIGTERM') } catch {}
      await until(() => exited, 20_000, 'cierre del cliente').catch(() => { try { process.kill(-clientProc.pid, 'SIGKILL') } catch {} })
      if (joined) check(await until(() => host.logs(id).some((l) => new RegExp(`${name} (left the game|lost connection)`).test(l)), 20_000, 'sale').then(() => true, () => false), 'al cerrar el cliente, el servidor ve que sale')
    }

    // 5) apagar guardando
    const t1 = Date.now()
    const done = await host.stop(id)
    check(done.status === 'stopped' && !done.error, `apagado con «stop» en ${((Date.now() - t1) / 1000).toFixed(1)} s`)
    check(host.logs(id).some((l) => /Stopping (the )?server|Saving/.test(l)), 'el servidor se paró ordenadamente (guardó el mundo)')
    check(fs.existsSync(path.join(folder, 'world')), 'el mundo está en la carpeta del servidor (donde lo tiene la persona)')
    check(!(await canConnect('127.0.0.1', run.port)), 'el puerto queda libre (no queda ningún proceso de Java huérfano)')

    // 6) encender otra vez
    const t2 = Date.now()
    await host.start(id)
    await until(() => ['running', 'error'].includes(host.view(id).status), 3 * 60_000, 'segundo arranque')
    check(host.view(id).status === 'running', `segundo arranque en ${((Date.now() - t2) / 1000).toFixed(0)} s`)
    await host.stop(id)
  } finally {
    try { if (clientProc && clientProc.exitCode === null) process.platform === 'win32' ? clientProc.kill() : process.kill(-clientProc.pid, 'SIGKILL') } catch {}
    for (const n of nodes) await n.stop().catch(() => {})
    await nodes.testnet?.destroy().catch(() => {})
    await host.shutdown().catch(() => {})
    await host.remove(id).catch(() => {})
    check(fs.existsSync(folder), 'quitar el servidor de Pchat no borra la carpeta de la persona')
  }
  if (!flag('conservar') && !arg('servidor')) fs.rmSync(path.join(folder, 'world'), { recursive: true, force: true })
  console.log(fails ? `\n${fails} COMPROBACIONES FALLARON` : '\nTODO BIEN')
  process.exit(fails ? 1 : 0)
})().catch((e) => { console.error('\n✘', e.message); process.exit(1) })
