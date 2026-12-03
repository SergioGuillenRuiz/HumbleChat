'use strict'
// Qué escucha el equipo y qué juegos conocidos hay funcionando: el análisis de /proc/net y de netstat con ejemplos reales, el
// catálogo, y (en Linux) una comprobación de verdad contra sockets abiertos por la propia prueba.
const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('net')
const dgram = require('dgram')
const { parseProcNet, parseNetstat, scopeV4, scopeV6, scopeText, listening } = require('../src/core/portscan')
const { GAMES, detectGames, withExtra } = require('../src/core/gamecatalog')
const { GameWatch } = require('../src/core/gamewatch')

const PROC_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:07E8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2073 1 00000000ec2a8e7f 100 0 0 10 0
   1: 0100007F:AFDD 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3201 1 00000000070b29e8 100 0 0 10 0
   2: 0100A8C0:63DD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 9922 2 000000000e83d6b3 100 0 0 10 0
   3: 0100007F:E2A4 0100007F:63DD 01 00000000:00000000 00:00000000 00000000  1000        0 5555 1 000000000e83d6b3 100 0 0 10 0
`
const PROC_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:63DD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:4E20 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 100 0 0 10 0
   3: 000080FE000000000000000000000001:1BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 100 0 0 10 0
`
const PROC_UDP = `   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  120: 00000000:4A5C 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 7777 2 0000000000000000 0
  121: 0100007F:9C40 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 8888 2 0000000000000000 0
`
const NETSTAT = `
Active Connections

  Proto  Local Address          Foreign Address        State
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING
  TCP    0.0.0.0:25565          0.0.0.0:0              ESCUCHANDO
  TCP    127.0.0.1:5432         0.0.0.0:0              LISTENING
  TCP    192.168.1.20:7777      0.0.0.0:0              LISTENING
  TCP    192.168.1.20:50111     52.1.2.3:443           ESTABLISHED
  TCP    [::]:445               [::]:0                 LISTENING
  TCP    [::1]:49664            [::]:0                 LISTENING
  TCP    [fe80::1%12]:8080      [::]:0                 LISTENING
  UDP    0.0.0.0:19132          *:*
  UDP    [::]:5353              *:*
  UDP    127.0.0.1:1900         *:*
  UDP    192.168.1.20:2456      *:*
`

test('alcance de las direcciones: todas, solo este equipo, o una concreta de la red', () => {
  assert.equal(scopeV4('00000000'), 'any')
  assert.equal(scopeV4('0100007F'), 'loopback')
  assert.equal(scopeV4('0100A8C0'), 'other') // 192.168.0.1
  assert.equal(scopeV4('zz'), 'other')
  assert.equal(scopeV6('0'.repeat(32)), 'any')
  assert.equal(scopeV6('00000000000000000000000001000000'), 'loopback')
  assert.equal(scopeV6('0000000000000000FFFF00000100007F'), 'loopback')
  assert.equal(scopeV6('0000000000000000FFFF00000100A8C0'), 'other')
  assert.equal(scopeV6('nope'), 'other')
  assert.equal(scopeText('0.0.0.0'), 'any')
  assert.equal(scopeText('[::]'), 'any')
  assert.equal(scopeText('127.0.0.1'), 'loopback')
  assert.equal(scopeText('[::1]'), 'loopback')
  assert.equal(scopeText('192.168.1.20'), 'other')
  assert.equal(scopeText('[fe80::1%12]'), 'other')
})

test('/proc/net/tcp y tcp6: solo los que están a la escucha, con su alcance', () => {
  assert.deepEqual(parseProcNet(PROC_TCP, 'tcp', false), [
    { proto: 'tcp', port: 0x07e8, scope: 'any' },
    { proto: 'tcp', port: 0xafdd, scope: 'loopback' },
    { proto: 'tcp', port: 0x63dd, scope: 'other' } // la conexión establecida de la última línea no cuenta
  ])
  assert.deepEqual(parseProcNet(PROC_TCP6, 'tcp', true).map((e) => [e.port, e.scope]), [[0x63dd, 'any'], [0x1f90, 'loopback'], [0x4e20, 'loopback'], [0x1bb, 'other']])
})

test('/proc/net/udp: solo los enlazados sin conexión', () => {
  assert.deepEqual(parseProcNet(PROC_UDP, 'udp', false), [{ proto: 'udp', port: 0x4a5c, scope: 'any' }])
})

test('netstat de Windows (con el estado traducido): a la escucha = remoto con puerto 0; UDP = «*:*»', () => {
  const t = parseNetstat(NETSTAT, 'tcp')
  assert.deepEqual(t.map((e) => [e.port, e.scope]), [[135, 'any'], [25565, 'any'], [5432, 'loopback'], [7777, 'other'], [445, 'any'], [49664, 'loopback'], [8080, 'other']])
  const u = parseNetstat(NETSTAT, 'udp')
  assert.deepEqual(u.map((e) => [e.port, e.scope]), [[19132, 'any'], [5353, 'any'], [1900, 'loopback'], [2456, 'other']])
})

test('basura de entrada: no lanza, no inventa y se acota', () => {
  for (const bad of [null, undefined, 42, '', '\n\n', 'a b c', '   1: zz:zz zz:zz 0A', '  TCP  nada  nada']) {
    assert.deepEqual(parseProcNet(bad, 'tcp', false), [])
    assert.deepEqual(parseNetstat(bad, 'tcp'), [])
  }
  const huge = 'cab\n' + Array.from({ length: 10000 }, (_, i) => `  ${i}: 00000000:${(1000 + i).toString(16).padStart(4, '0')} 00000000:0000 0A x`).join('\n')
  assert.ok(parseProcNet(huge, 'tcp', false).length <= 4000)
})

test('catálogo: reconoce el servidor por su puerto y avisa si no es alcanzable desde este equipo', () => {
  const l = [{ proto: 'tcp', port: 25565, scope: 'any' }, { proto: 'tcp', port: 22, scope: 'any' }, { proto: 'udp', port: 2456, scope: 'other' }, { proto: 'udp', port: 27015, scope: 'loopback' }, { proto: 'tcp', port: 27015, scope: 'loopback' }]
  const g = detectGames(l)
  assert.deepEqual(g.map((x) => x.id), ['minecraft', 'valheim', 'source'])
  assert.equal(g[0].reachable, true); assert.deepEqual(g[0].protos, ['tcp'])
  assert.equal(g[1].reachable, false) // solo escucha en una IP de la red: desde 127.0.0.1 no se llega
  assert.deepEqual(g[2].protos, ['udp', 'tcp'])
  assert.deepEqual(detectGames([]), [])
  assert.deepEqual(detectGames(null), [])
  assert.deepEqual(detectGames([{ proto: 'udp', port: 25565, scope: 'any' }]), []) // Minecraft Java va por TCP: un UDP en ese puerto no es él
})

test('el catálogo es coherente: ids únicos, puertos válidos, sin duplicar puerto+protocolo', () => {
  const ids = new Set(); const pp = new Set()
  for (const g of GAMES) {
    assert.ok(!ids.has(g.id)); ids.add(g.id)
    assert.ok(Number.isInteger(g.port) && g.port > 1023 && g.port < 65536, g.id) // ningún puerto de servicios del sistema
    assert.ok(g.protos.length && g.protos.every((p) => p === 'tcp' || p === 'udp'))
    for (const p of g.protos) { const k = `${p}:${g.port}`; assert.ok(!pp.has(k), 'duplicado ' + k); pp.add(k) }
  }
})

test('catálogo extra (solo pruebas): lo inválido se descarta', () => {
  const c = withExtra([{ id: 'prueba', name: 'Juego de prueba', port: 40000, protos: ['tcp'] }, { id: 'MAL ID', name: 'x', port: 1 }, { id: 'minecraft', name: 'repetido', port: 5 }, null, { id: 'p2', name: 'p', port: 70000 }, { id: 'p3', name: 'p', port: 5000, protos: ['icmp'] }])
  assert.deepEqual(c.slice(GAMES.length).map((g) => g.id), ['prueba'])
  assert.equal(withExtra('no'), GAMES)
})

test('de verdad (Linux): un servidor TCP y un UDP abiertos por la prueba aparecen con su alcance', { skip: process.platform !== 'linux' }, async () => {
  const tcpLoop = net.createServer(); const tcpAny = net.createServer(); const udp = dgram.createSocket('udp4')
  await new Promise((r) => tcpLoop.listen(0, '127.0.0.1', r))
  await new Promise((r) => tcpAny.listen(0, '0.0.0.0', r))
  await new Promise((r) => udp.bind(0, '0.0.0.0', r))
  try {
    const { supported, list } = await listening()
    assert.equal(supported, true)
    const find = (proto, port) => list.find((e) => e.proto === proto && e.port === port)
    assert.equal(find('tcp', tcpLoop.address().port)?.scope, 'loopback')
    assert.equal(find('tcp', tcpAny.address().port)?.scope, 'any')
    assert.equal(find('udp', udp.address().port)?.scope, 'any')
    // y deja de salir cuando se cierra
    const port = tcpLoop.address().port
    await new Promise((r) => tcpLoop.close(r))
    assert.equal((await listening()).list.some((e) => e.proto === 'tcp' && e.port === port), false)
  } finally { tcpAny.close(); try { udp.close() } catch {} try { tcpLoop.close() } catch {} }
})

test('sin sistema soportado o sin poder mirar: no lanza y lo dice', async () => {
  assert.deepEqual(await listening({ platform: 'darwin' }), { supported: false, list: [] })
  assert.deepEqual(await listening({ platform: 'linux', readFile: async () => { throw new Error('sin permiso') } }), { supported: false, list: [] })
  assert.deepEqual(await listening({ platform: 'win32', run: async () => '' }), { supported: false, list: [] })
  const w = await listening({ platform: 'win32', run: async () => NETSTAT })
  assert.equal(w.supported, true)
  assert.ok(w.list.some((e) => e.proto === 'tcp' && e.port === 25565 && e.scope === 'any'))
})

test('la vigilancia avisa una sola vez por juego, no avisa de lo ya compartido ni de lo inalcanzable, y vuelve a avisar si se cierra y reabre', async () => {
  let games = []
  const found = []
  const w = new GameWatch({ detect: async () => ({ games }), onFound: (g) => found.push(g.id) })
  const mc = { id: 'minecraft', port: 25565, reachable: true, shared: false }
  assert.equal(await w.tick(), 0)
  games = [mc]
  assert.equal(await w.tick(), 1)
  assert.equal(await w.tick(), 0) // sigue abierto: no se repite
  games = [{ ...mc, shared: true }]
  assert.equal(await w.tick(), 0)
  games = [mc] // lo deja de compartir a propósito: tampoco insiste
  assert.equal(await w.tick(), 0)
  games = [] // se cierra el servidor…
  await w.tick()
  games = [mc] // …y se vuelve a abrir
  assert.equal(await w.tick(), 1)
  games = [{ id: 'valheim', port: 2456, reachable: false, shared: false }]
  assert.equal(await w.tick(), 0) // solo escucha en una IP de la red
  assert.deepEqual(found, ['minecraft', 'minecraft'])
})

test('la vigilancia no lanza aunque falle la detección o el aviso, y no se pisa a sí misma', async () => {
  const bad = new GameWatch({ detect: async () => { throw new Error('boom') }, onFound: () => {} })
  assert.equal(await bad.tick(), 0)
  const bad2 = new GameWatch({ detect: async () => ({ games: [{ id: 'a', port: 1000, reachable: true, shared: false }] }), onFound: () => { throw new Error('boom') } })
  assert.equal(await bad2.tick(), 1)
  let release
  const slow = new GameWatch({ detect: () => new Promise((r) => { release = () => r({ games: [] }) }), onFound: () => {} })
  const first = slow.tick()
  assert.equal(await slow.tick(), 0) // la segunda no empieza mientras la primera sigue
  release(); await first
})
