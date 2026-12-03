'use strict'
// Sonda de red REAL para «Jugar juntos» y la recuperación con amigos, SIN ventanas: dos nodos de Pchat en esta máquina que se
// encuentran por la DHT PÚBLICA (y por tu router de verdad), con servicios TCP y UDP reales. Mide lo que las pruebas con la red local
// no pueden: cuánto tarda en encontrarse, la latencia y el rendimiento del túnel frente a una conexión directa, IPv6, que el puerto
// local no se vea desde la red de casa y la entrega de una parte de recuperación por la DHT pública.
//   node scripts/ports-live.js [--rapido]      (--rapido: menos datos, para una primera pasada)
// Sale con 0 si todo lo comprobable ha ido bien y 1 si algo falla. Nada se instala ni se abre en el sistema salvo puertos locales efímeros.
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const dgram = require('dgram')
const crypto = require('crypto')
const { ChatNode } = require('../src/core/node')
const { Vault } = require('../src/core/vault')
const backup = require('../src/core/backup')
const R = require('../src/core/recovery')
const { RecoverySession, sendHelp } = require('../src/core/recoverysession')

const FAST = process.argv.includes('--rapido')
const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-live-'))
const waitFor = async (fn, ms, what) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(100) } throw new Error('tiempo agotado esperando: ' + what) }
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }
const ms = (n) => (n < 10 ? n.toFixed(2) : n.toFixed(1)) + ' ms'
const results = []
const check = (name, ok, extra = '') => { results.push([name, ok]); log(ok ? '✔' : '✘', name, extra) }

const listen = (srv, port, host) => new Promise((res, rej) => { srv.once('error', rej); srv.listen(port, host, () => res(srv.address().port)) })
const connect = (port, host = '127.0.0.1') => new Promise((res, rej) => { const s = net.connect({ port, host }); s.setNoDelay(true); s.once('connect', () => res(s)); s.once('error', rej) })

/** 1 byte de ida y vuelta, n veces: latencia del camino completo. */
async function pingPong(port, n, host) {
  const s = await connect(port, host)
  const times = []
  let fail = null
  s.on('error', (e) => { fail = e })
  for (let i = 0; i < n; i++) {
    const t = process.hrtime.bigint()
    await new Promise((res, rej) => { if (fail) return rej(fail); s.once('data', res); s.write('x') })
    times.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  s.destroy()
  return times
}

/** Manda `bytes` y espera a que vuelvan todos (eco): segundos totales. */
async function bulk(port, bytes) {
  const s = await connect(port)
  const chunk = crypto.randomBytes(64 * 1024)
  let got = 0
  const done = new Promise((res, rej) => { s.on('data', (d) => { got += d.length; if (got >= bytes) res() }); s.once('error', rej) })
  const t = process.hrtime.bigint()
  for (let sent = 0; sent < bytes; sent += chunk.length) { if (!s.write(chunk.subarray(0, Math.min(chunk.length, bytes - sent)))) await new Promise((r) => s.once('drain', r)) }
  await done
  s.destroy()
  return Number(process.hrtime.bigint() - t) / 1e9
}

const udpSock = () => new Promise((res) => { const s = dgram.createSocket('udp4'); s.bind(0, '127.0.0.1', () => res(s)) })
async function udpRtt(port, n) {
  const s = await udpSock()
  const times = []
  for (let i = 0; i < n; i++) {
    const t = process.hrtime.bigint()
    const got = await new Promise((res) => { const to = setTimeout(() => res(false), 2000); s.once('message', () => { clearTimeout(to); res(true) }); s.send('x', port, '127.0.0.1') })
    if (got) times.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  s.close()
  return { times, lost: n - times.length }
}
async function udpBurst(port, pps, secs, size = 1000) {
  const s = await udpSock()
  let got = 0
  s.on('message', () => { got++ })
  const total = pps * secs
  const payload = Buffer.alloc(size, 7)
  const t = Date.now()
  for (let i = 0; i < total; i++) { s.send(payload, port, '127.0.0.1'); const due = t + ((i + 1) * 1000) / pps; const wait = due - Date.now(); if (wait > 1) await sleep(wait) }
  await sleep(1500)
  s.close()
  return { total, got }
}

;(async () => {
  console.log(`Sonda de red real · Node ${process.version} · ${process.platform} ${os.release()}`)
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)
  console.log(`Interfaz de red: ${lan ? lan.address : 'ninguna'}\n`)
  const key = crypto.randomBytes(32).toString('hex')
  const nodes = []
  const servers = []
  try {
    // ── 1. Dos nodos que se encuentran por la DHT pública ──
    const mk = async (name) => { const n = new ChatNode({ dir: tmp(), groupKey: key }); await n.start(); n.setName(name); nodes.push(n); return n }
    const [A, B] = [await mk('Ana'), await mk('Beto')]
    const tFind = Date.now()
    await waitFor(() => A.peers.has(B.id) && B.peers.has(A.id), 180000, 'que los dos nodos se encuentren por la DHT pública')
    check('los dos nodos se encuentran por la DHT pública', true, `en ${((Date.now() - tFind) / 1000).toFixed(1)} s`)

    // ── 2. Servicios reales en «el equipo de Ana» ──
    const tcpEcho = net.createServer((s) => { s.setNoDelay(true); s.pipe(s) })
    const udpEcho = dgram.createSocket('udp4')
    udpEcho.on('message', (m, r) => udpEcho.send(m, r.port, r.address))
    servers.push(tcpEcho, { close: () => udpEcho.close() })
    const tcpPort = await listen(tcpEcho, 0, '127.0.0.1')
    const udpPort = await new Promise((res) => udpEcho.bind(0, '127.0.0.1', () => res(udpEcho.address().port)))
    A.ports.consent = async () => true
    B.ports.consent = async () => true
    const [tcpShare] = await A.ports.create({ port: tcpPort, protos: ['tcp'], allow: [B.id], name: 'eco TCP' })
    const [udpShare] = await A.ports.create({ port: udpPort, protos: ['udp'], allow: [B.id], name: 'eco UDP' })
    await waitFor(() => B.ports.offers.size === 2, 30000, 'las dos ofertas')
    const useTcp = await B.ports.use(A.id, tcpShare.id)
    const useUdp = await B.ports.use(A.id, udpShare.id)
    log(`túnel TCP: 127.0.0.1:${useTcp.port} → equipo de Ana :${tcpPort} · UDP: ${useUdp.port} → :${udpPort}`)

    // ── 3. Latencia de TCP: directa frente al túnel ──
    await pingPong(tcpPort, 20)
    await pingPong(useTcp.port, 20)
    const n = FAST ? 200 : 600
    const direct = await pingPong(tcpPort, n)
    const tunnel = await pingPong(useTcp.port, n)
    log(`TCP 1 byte ida y vuelta (${n}): directa p50 ${ms(pct(direct, 0.5))} · túnel p50 ${ms(pct(tunnel, 0.5))}, p95 ${ms(pct(tunnel, 0.95))}, p99 ${ms(pct(tunnel, 0.99))}, máx ${ms(Math.max(...tunnel))}`)
    check('el túnel TCP responde y su latencia es razonable (p95 < 100 ms en la misma máquina)', pct(tunnel, 0.95) < 100)

    // ── 4. Rendimiento de TCP con datos ──
    const MB = FAST ? 32 : 128
    const tDirect = await bulk(tcpPort, MB * 1024 * 1024)
    const tTunnel = await bulk(useTcp.port, MB * 1024 * 1024)
    log(`TCP ${MB} MiB de ida y vuelta: directa ${(MB / tDirect).toFixed(0)} MiB/s · túnel ${(MB / tTunnel).toFixed(1)} MiB/s (${((MB * 8) / tTunnel).toFixed(0)} Mbit/s en cada sentido)`)
    check('el túnel TCP mueve datos a más de 20 Mbit/s en cada sentido', (MB * 8) / tTunnel > 20)

    // ── 5. Muchas conexiones a la vez ──
    const tPar = Date.now()
    const par = await Promise.all(Array.from({ length: 20 }, () => pingPong(useTcp.port, 50)))
    log(`20 conexiones TCP a la vez × 50 ida y vuelta: ${(Date.now() - tPar) / 1000} s · p95 ${ms(pct(par.flat(), 0.95))}`)
    check('20 conexiones TCP simultáneas funcionan', par.every((a) => a.length === 50))

    // ── 6. UDP ──
    const u = await udpRtt(useUdp.port, FAST ? 100 : 300)
    log(`UDP ida y vuelta (${u.times.length + u.lost}): p50 ${ms(pct(u.times, 0.5))}, p95 ${ms(pct(u.times, 0.95))}, perdidos ${u.lost}`)
    check('UDP: sin pérdidas con tráfico suave', u.lost === 0)
    const b = await udpBurst(useUdp.port, 500, FAST ? 3 : 6)
    log(`UDP a 500 datagramas/s de 1000 bytes (${(500 * 1000 * 8 / 1e6).toFixed(0)} Mbit/s): llegaron ${b.got} de ${b.total} (${((1 - b.got / b.total) * 100).toFixed(1)} % perdidos)`)
    check('UDP: ritmo de un juego (500 por segundo) sin pérdidas apreciables (< 2 %)', 1 - b.got / b.total < 0.02)

    // ── 7. IPv6 (el servicio escucha solo en ::1) ──
    try {
      const v6 = net.createServer((s) => s.pipe(s))
      servers.push(v6)
      const p6 = await listen(v6, 0, '::1')
      const [sh6] = await A.ports.create({ port: p6, protos: ['tcp'], allow: [B.id], name: 'eco IPv6' })
      await waitFor(() => [...B.ports.offers.values()].some((o) => o.id === sh6.id), 30000, 'oferta IPv6')
      const u6 = await B.ports.use(A.id, sh6.id)
      const t6 = await pingPong(u6.port, 20)
      check('un servicio que solo escucha en ::1 también se alcanza por el túnel', t6.length === 20, `p50 ${ms(pct(t6, 0.5))}`)
    } catch (e) { check('IPv6 (::1)', false, e.message) }

    // ── 8. El puerto local NO se ve desde la red de casa ──
    if (lan) {
      const visible = await new Promise((res) => { const s = net.connect({ port: useTcp.port, host: lan.address }); s.setTimeout(2000, () => { s.destroy(); res(false) }); s.once('connect', () => { s.destroy(); res(true) }); s.once('error', () => res(false)) })
      check(`el puerto del túnel NO se ve desde la dirección de red (${lan.address})`, !visible)
    }

    // ── 9. Latencias entre los dos nodos (las que usa «quién debería alojar») ──
    A.lat.limits = { ...A.lat.limits, PING_MS: 1500 }; B.lat.limits = { ...B.lat.limits, PING_MS: 1500 }
    A.lat.stop(); A.lat.start(); B.lat.stop(); B.lat.start()
    await sleep(6000)
    const la = A.lat.mine()[B.id]
    const lb = B.lat.mine()[A.id]
    check('las latencias entre nodos se miden por la conexión real', Number.isFinite(la) && Number.isFinite(lb), `Ana→Beto ${la} ms · Beto→Ana ${lb} ms`)

    // ── 10. Recuperación de cuenta por la DHT pública ──
    const dir = tmp()
    const vault = new Vault(crypto.randomBytes(32))
    const seed = crypto.randomBytes(32).toString('hex')
    vault.writeJson(path.join(dir, 'identity.json'), { seed, name: 'Ana' }, 'identity')
    const K = crypto.randomBytes(32)
    const blob = backup.createBackup({ identityDir: dir, rooms: [{ key: crypto.randomBytes(32).toString('hex'), name: 'Sala', epoch: 0 }], vault, phrase: R.phraseOf(K), withAvatar: false })
    const set = R.makePackages({ owner: R.idOfSeed(seed), t: 2, n: 3, blob, K })
    const session = new RecoverySession() // sin DHT inyectada: la pública, como el equipo nuevo de verdad
    const code = await session.start()
    log(`equipo nuevo escuchando en la DHT pública · código ${code.slice(0, 11)}…`)
    const done = new Promise((r) => session.once('done', r))
    const tA = Date.now()
    const r1 = await sendHelp(A.swarm.dht, R.decodeCode(code), set.packages[0], 'Ana', { timeout: 120000 })
    log(`1.ª parte entregada en ${((Date.now() - tA) / 1000).toFixed(1)} s`)
    const tB = Date.now()
    const r2 = await sendHelp(B.swarm.dht, R.decodeCode(code), set.packages[1], 'Beto', { timeout: 120000 })
    log(`2.ª parte entregada en ${((Date.now() - tB) / 1000).toFixed(1)} s`)
    const res = await Promise.race([done, sleep(10000).then(() => null)])
    check('la recuperación por la DHT pública entrega las partes y abre la cuenta', !r1.done && r2.done === true && res?.ok === true && res.data.identity.seed === seed)
    await session.stop()
  } catch (e) {
    check('la sonda terminó sin errores', false, e.stack || e.message)
  } finally {
    for (const s of servers) { try { s.close() } catch {} }
    for (const n of nodes) await n.stop().catch(() => {})
  }
  const bad = results.filter(([, ok]) => !ok)
  console.log(`\n${results.length - bad.length} de ${results.length} comprobaciones correctas${bad.length ? ' · FALLAN: ' + bad.map(([n]) => n).join('; ') : ''}`)
  process.exit(bad.length ? 1 : 0)
})()
