'use strict'
// Control remoto con nodos REALES (red de pruebas local): los mensajes viajan por la conexión directa y autenticada, con el cableado
// de producción (rcmain.js) y Electron sustituido por dobles. El inyector «graba» en vez de tocar el sistema.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { createRemoteControl } = require('../src/main/rcmain')
const P = require('../src/core/rcproto')

const key = () => crypto.randomBytes(32).toString('hex')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-rcn-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 15000, what = 'condición') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) }
  throw new Error('timeout esperando: ' + what)
}

let testnet
const nodes = []
async function spawn(k) {
  const n = new ChatNode({ dir: tmp(), groupKey: k, dht: testnet.createNode(), relay: { beatMs: 300, expireMs: 2500 } })
  await n.start(); nodes.push(n)
  return n
}
test.before(async () => { testnet = await createTestnet(3) })
test.after(async () => { for (const n of nodes) await n.stop().catch(() => {}); await testnet.destroy() })

/** Electron de mentira, con lo justo que usa rcmain.js. */
function fakeElectron() {
  const log = { dialogs: [], banners: [], shortcuts: new Map() }
  class BrowserWindow {
    constructor(o) { this.o = o; this.dead = false; this.visible = false; log.banners.push(this); this.webContents = { setWindowOpenHandler() {}, on() {} } }
    setAlwaysOnTop() {} setMenuBarVisibility() {} on() {}
    async loadURL(u) { this.url = u }
    showInactive() { this.visible = true }
    getBounds() { return { x: this.o.x, y: this.o.y, width: this.o.width, height: this.o.height } }
    isDestroyed() { return this.dead } isVisible() { return this.visible } isMinimized() { return false }
    destroy() { this.dead = true; this.visible = false }
  }
  const electron = {
    BrowserWindow,
    dialog: { showMessageBox: (_p, opts) => new Promise((resolve) => { log.dialogs.push({ opts, resolve }); opts.signal?.addEventListener('abort', () => resolve({ response: 1 })) }) },
    globalShortcut: { register: (a, fn) => { log.shortcuts.set(a, fn); return true }, isRegistered: (a) => log.shortcuts.has(a), unregister: (a) => { log.shortcuts.delete(a) }, unregisterAll() {} },
    screen: { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0 }], dipToScreenPoint: (p) => ({ x: p.x, y: p.y }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    ipcMain: { on() {}, handle() {} },
    Notification: class { static isSupported() { return false } },
    clipboard: { text: '', readText() { return Promise.resolve(this.text) }, writeText(t) { this.text = t; return Promise.resolve() } } // asíncrono, como el de Electron reciente
  }
  return { electron, log }
}

/** La parte de «aplicación» de un nodo: lo que main.js hace al crear el nodo de una sala. */
function app(node, name, limits, settings = {}) {
  const { electron, log } = fakeElectron()
  const sink = []
  const ui = []
  const room = { id: 'sala-' + name, name: 'Sala de ' + name }
  const rc = createRemoteControl({
    electron, send: (t, d) => ui.push([t, d]), getWin: () => null, getNode: () => node, getRoom: () => room,
    screenInfo: () => ({ displayId: '1' }), sink, log: () => {}, getSetting: (k) => settings[k],
    env: { HUMBLECHAT_RC_TEST: 'record', ...(limits ? { HUMBLECHAT_RC_LIMITS: JSON.stringify(limits) } : {}) }
  })
  node.on('rc', (from, d) => rc.onNodeMessage(node, room, from, d))
  node.on('peer-left', (id) => rc.peerGone(room, id))
  const h = {}
  rc.register((n, fn) => { h[n] = (...a) => fn({}, ...a) })
  return { node, rc, log, sink, ui, h, room, clipboard: electron.clipboard, last: (role) => [...ui].reverse().find((u) => u[0] === 'rc' && u[1].role === role)?.[1] }
}

/** Dos amigos conectados, los dos en la misma llamada, y el anfitrión compartiendo una pantalla entera. */
async function duo(limits, hostSettings) {
  const K = key()
  const [a, b] = [await spawn(K), await spawn(K)]
  await until(() => a.peers.has(b.id) && b.peers.has(a.id), 20000, 'conexión')
  a.setName('Ana'); b.setName('Beto')
  await until(() => b.store.names.get(a.id)?.name === 'Ana' && a.store.names.get(b.id)?.name === 'Beto', 8000, 'nombres')
  const A = app(a, 'ana'); const B = app(b, 'beto', limits, hostSettings)
  a.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: false, cam: false })
  b.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: true, cam: false })
  await until(() => a.peers.get(b.id)?.voice?.ch === 'voz-general' && b.peers.get(a.id)?.voice?.ch === 'voz-general', 8000, 'los dos en la llamada')
  assert.deepEqual(await B.h['rc:share'](true, 'screen:0:0'), { rc: true })
  return { A, B, a, b }
}

async function grant(A, B) {
  assert.equal(await A.h['rc:request'](B.node.id), true)
  await until(() => B.log.dialogs.length === 1, 5000, 'diálogo en el anfitrión')
  B.log.dialogs[0].resolve({ response: 0 })
  await until(() => A.last('client')?.state === 'active' && B.last('host')?.state === 'active', 8000, 'sesión activa')
}
const injected = (B) => B.sink.filter((e) => ['move', 'btn', 'wheel', 'key'].includes(e[0]))

test('de punta a punta por la red: pedir, diálogo nativo, aviso, atajo y entrada del controlador aplicada', async () => {
  const { A, B } = await duo()
  await grant(A, B)
  const dlg = B.log.dialogs[0].opts
  assert.equal(dlg.type, 'warning'); assert.equal(dlg.defaultId, 1, 'por defecto, rechazar'); assert.equal(dlg.cancelId, 1)
  assert.equal(dlg.buttons[0], 'Permitir esta vez'); assert.match(dlg.message, /Ana/)
  assert.match(dlg.detail, /Sala de beto/); assert.ok(dlg.detail.includes(A.node.id.slice(0, 8)), 'enseña el código de la persona')
  assert.equal(B.log.banners.length, 1); assert.equal(B.log.banners[0].visible, true)
  assert.match(B.log.banners[0].url, /rcbanner\.html\?n=Ana/)
  assert.ok(B.log.shortcuts.has(B.rc.SHORTCUT), 'atajo de emergencia registrado')
  assert.deepEqual(B.sink[0], ['init'])

  const n = await A.h['rc:input']([{ e: 'm', x: 0.5, y: 0.25 }, { e: 'd', b: 2, x: 0.5, y: 0.25 }, { e: 'u', b: 2, x: 0.5, y: 0.25 }, { e: 'k', c: 'KeyH', d: 1 }, { e: 'k', c: 'KeyH', d: 0 }])
  assert.equal(n, 5)
  await until(() => injected(B).length >= 6, 5000, 'entrada aplicada')
  assert.deepEqual(injected(B).slice(0, 6), [['move', 960, 270], ['move', 960, 270], ['btn', 2, true], ['move', 960, 270], ['btn', 2, false], ['key', 35, true]])

  await A.h['rc:stop']()
  await until(() => B.last('host')?.state === 'idle' && A.last('client')?.state === 'idle', 5000, 'fin')
  assert.ok(B.sink.some((e) => e[0] === 'key' && e[1] === 35 && e[2] === false))
  assert.equal(B.sink.at(-1)[0], 'close')
  assert.equal(B.log.banners[0].dead, true); assert.equal(B.log.shortcuts.size, 0)
})

test('el anfitrión rechaza: no hay aviso, ni atajo, ni inyector; el controlador se entera', async () => {
  const { A, B } = await duo()
  assert.equal(await A.h['rc:request'](B.node.id), true)
  await until(() => B.log.dialogs.length === 1, 5000)
  B.log.dialogs[0].resolve({ response: 1 })
  await until(() => A.last('client')?.state === 'idle' && A.last('client').why === 'denied', 5000, 'denegado')
  assert.deepEqual(B.sink, []); assert.equal(B.log.banners.length, 0); assert.equal(B.log.shortcuts.size, 0)
  await A.h['rc:input']([{ e: 'm', x: 0.1, y: 0.1 }])
  await sleep(200)
  assert.deepEqual(B.sink, [], 'sin permiso, ni una orden llega al inyector')
})

test('un tercer miembro no puede colarse: su petición es «ocupado» y su entrada, falsa o no, se ignora', async () => {
  const K = key()
  const [a, b, c] = [await spawn(K), await spawn(K), await spawn(K)]
  await until(() => [a, b, c].every((n) => n.peers.size === 2), 20000, 'malla')
  const [A, B, C] = [app(a, 'ana'), app(b, 'beto'), app(c, 'cris')]
  for (const n of [a, b, c]) n.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: n === b, cam: false })
  await until(() => [a, b, c].every((n) => [...n.peers.values()].every((p) => p.voice?.ch === 'voz-general')), 8000)
  await B.h['rc:share'](true, 'screen:0:0')
  await grant(A, B)
  // C pide mientras A controla
  assert.equal(await C.h['rc:request'](b.id), true)
  await until(() => C.last('client')?.state === 'idle', 5000, 'C recibe «ocupado»')
  assert.equal(C.last('client').why, 'busy')
  assert.equal(B.log.dialogs.length, 1, 'no hay un segundo diálogo')
  // C inventa mensajes de entrada y de fin con sids al azar
  const before = injected(B).length
  for (let i = 0; i < 20; i++) {
    c.rcSend(b.id, { k: 'in', sid: crypto.randomBytes(16).toString('hex'), seq: i, evs: [{ e: 'k', c: 'KeyZ', d: 1 }] })
    c.rcSend(b.id, { k: 'end', sid: crypto.randomBytes(16).toString('hex'), why: 'stop' })
  }
  await sleep(300)
  assert.equal(injected(B).length, before, 'nada de C se inyecta')
  assert.equal(B.last('host').state, 'active', 'y la sesión de A sigue')
  await A.h['rc:input']([{ e: 'k', c: 'KeyQ', d: 1 }])
  await until(() => injected(B).length === before + 1, 5000, 'A sí')
})

test('sin conexión directa (solo por un tercero) no hay control: el relé no se usa nunca', async () => {
  const K = key()
  const [a, b, c] = [await spawn(K), await spawn(K), await spawn(K)]
  await until(() => [a, b, c].every((n) => n.peers.size === 2), 20000, 'malla')
  for (const [x, y] of [[a, b], [b, a]]) { x.swarm.peers.get(y.id)?.ban(true); x.peers.get(y.id)?.conn.destroy() }
  await until(() => !a.peers.has(b.id) && !b.peers.has(a.id) && a.peers.has(c.id) && b.peers.has(c.id), 15000, 'sin conexión directa A–B')
  const [A, B] = [app(a, 'ana'), app(b, 'beto')]
  a.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: false, cam: false })
  b.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: true, cam: false })
  await B.h['rc:share'](true, 'screen:0:0')
  assert.equal(a.rcSend(b.id, { k: 'req', rid: 'b'.repeat(16) }), false, 'rcSend solo va por conexión directa')
  assert.equal(await A.h['rc:request'](b.id), false)
  await sleep(300)
  assert.equal(B.log.dialogs.length, 0)
  // pero las señales de la llamada SÍ viajan por el relé: la diferencia es deliberada
  const got = []
  b.on('signal', (f, d) => got.push([f, d]))
  assert.equal(a.signal(b.id, { type: 'offer' }), true)
  await until(() => got.length === 1, 8000)
})

test('quien no está en la llamada no puede ni preguntar; sin pantalla entera compartida tampoco', async () => {
  const { A, B, a } = await duo()
  a.setVoice(null)
  await until(() => !B.node.peers.get(a.id)?.voice, 5000)
  assert.equal(await A.h['rc:request'](B.node.id), true, 'la petición sale')
  await until(() => A.last('client')?.state === 'idle', 5000)
  assert.equal(A.last('client').why, 'nocall'); assert.equal(B.log.dialogs.length, 0)
  a.setVoice({ ch: 'voz-general', mute: false, deaf: false, share: false, cam: false })
  await until(() => B.node.peers.get(a.id)?.voice?.ch === 'voz-general', 5000)
  await B.h['rc:share'](false)
  await A.h['rc:request'](B.node.id)
  await until(() => A.last('client')?.why === 'notsharing', 5000)
  assert.equal(B.log.dialogs.length, 0)
  // una ventana suelta (no pantalla entera) no se puede ceder
  assert.deepEqual(await B.h['rc:share'](true, 'window:123:0'), { rc: false, reason: 'solo se puede manejar una pantalla entera, no una ventana' })
})

test('el controlador se desconecta: se corta en el acto y se suelta todo lo pulsado', async () => {
  const { A, B, a } = await duo()
  await grant(A, B)
  await A.h['rc:input']([{ e: 'k', c: 'ControlLeft', d: 1 }, { e: 'd', b: 0, x: 0.5, y: 0.5 }])
  await until(() => injected(B).some((e) => e[0] === 'btn' && e[2] === true), 5000)
  await a.stop()
  await until(() => B.last('host')?.state === 'idle', 8000, 'sesión cortada al irse el controlador')
  assert.ok(B.sink.some((e) => e[0] === 'key' && e[1] === 29 && e[2] === false), 'Ctrl soltado')
  assert.ok(B.sink.some((e) => e[0] === 'btn' && e[1] === 0 && e[2] === false), 'botón soltado')
  assert.equal(B.log.banners[0].dead, true)
})

test('parada de emergencia del anfitrión: corta y se lo dice al controlador', async () => {
  const { A, B } = await duo()
  await grant(A, B)
  B.log.shortcuts.get(B.rc.SHORTCUT)()
  await until(() => A.last('client')?.state === 'idle' && A.last('client').why === 'host', 5000, 'el controlador se entera')
  assert.equal(B.last('host').state, 'idle')
  assert.equal(await A.h['rc:input']([{ e: 'm', x: 0.5, y: 0.5 }]), 0)
})

test('hombre muerto por la red: si el controlador deja de dar señales, el anfitrión corta solo', async () => {
  const { A, B } = await duo({ DEAD_MS: 1500 })
  await grant(A, B)
  A.rc.client.tick = () => {} // el controlador «se cuelga»: no manda latidos
  await until(() => B.last('host')?.state === 'idle', 8000, 'corte por silencio')
  assert.equal(B.last('host').why, 'lost')
})

test('mensajes que no son del protocolo se ignoran: ni diálogo ni nada', async () => {
  const { A, B, a } = await duo()
  for (const d of ['x', null, 5, [], { k: 'req' }, { k: 'req', rid: 'zz' }, { k: 'in', sid: 'a'.repeat(32), seq: 0, evs: [] }, { k: 'req', rid: 'b'.repeat(16), extra: 1 }, { k: 'zzz' }]) a.rcSend(B.node.id, d)
  a.peers.get(B.node.id).send({ t: 'rc', d: { k: 'hb', sid: 'a'.repeat(32), pad: 'x'.repeat(5000) } }) // demasiado grande
  await sleep(400)
  assert.equal(B.log.dialogs.length, 0); assert.deepEqual(B.sink, []); assert.equal(B.last('host'), undefined)
  void A
})

test('un mensaje de control NO puede venir de alguien que aún no es miembro: rcSend lo impide en el origen', async () => {
  const K = key()
  const a = await spawn(K)
  assert.equal(a.rcSend('f'.repeat(64), { k: 'req', rid: 'b'.repeat(16) }), false, 'sin conexión con esa persona')
})

test('la geometría: lo normalizado llega a la pantalla compartida y el aviso queda arriba al centro', async () => {
  const { A, B } = await duo()
  await grant(A, B)
  const b = B.log.banners[0].o
  assert.equal(b.y, 0); assert.equal(b.x, (1920 - 520) / 2); assert.equal(b.alwaysOnTop, true)
  // el ratón dentro del aviso (arriba, centro) no se inyecta; fuera sí
  await A.h['rc:input']([{ e: 'm', x: 0.5, y: 0.01 }, { e: 'd', b: 0, x: 0.5, y: 0.01 }])
  await sleep(300)
  assert.deepEqual(injected(B), [], 'dentro del aviso, nada')
  await A.h['rc:input']([{ e: 'm', x: 0.1, y: 0.5 }])
  await until(() => injected(B).length === 1, 5000)
  assert.deepEqual(injected(B)[0], ['move', Math.round(0.1 * 1919), Math.round(0.5 * 1079)])
  void P
})

// ───────────── Portapapeles de texto por la red real ─────────────
test('portapapeles por la red: el ajuste lo ofrece en el diálogo, la casilla lo concede y el texto va y viene sin pasar por la interfaz', async () => {
  const { A, B } = await duo(undefined, { rcClipboard: true })
  A.clipboard.text = 'texto del controlador'
  B.clipboard.text = 'texto del anfitrión'
  assert.equal(await A.h['rc:request'](B.node.id), true)
  await until(() => B.log.dialogs.length === 1, 5000, 'diálogo')
  const o = B.log.dialogs[0].opts
  assert.match(o.checkboxLabel, /copiar y pegar texto/); assert.equal(o.checkboxChecked, true); assert.equal(o.defaultId, 1, 'sigue rechazando por defecto')
  assert.match(o.detail, /portapapeles/)
  B.log.dialogs[0].resolve({ response: 0, checkboxChecked: true })
  await until(() => A.last('client')?.state === 'active' && A.last('client').clip === true, 8000, 'sesión con portapapeles')
  assert.equal(await A.h['rc:clipPush'](), true)
  await until(() => B.clipboard.text === 'texto del controlador', 5000, 'llega al anfitrión')
  await until(() => B.ui.some((u) => u[1].clipEvent === 'in'), 3000, 'se avisa al anfitrión')
  B.clipboard.text = 'otro texto del anfitrión'
  await sleep(1600)
  assert.equal(await A.h['rc:clipPull'](), true)
  await until(() => A.clipboard.text === 'otro texto del anfitrión', 5000, 'llega al controlador')
  assert.ok(A.ui.some((u) => u[1].clipGot === 24))
  assert.ok(B.ui.some((u) => u[1].clipEvent === 'out'), 'se avisa al anfitrión de que lo han leído')
})

test('portapapeles por la red: con el ajuste desactivado el diálogo no lo ofrece y el controlador no puede usarlo', async () => {
  const { A, B } = await duo()
  A.clipboard.text = 'no debe llegar'
  B.clipboard.text = 'privado'
  await grant(A, B)
  assert.equal(B.log.dialogs[0].opts.checkboxLabel, undefined)
  assert.equal(A.last('client').clip, false)
  assert.equal(await A.h['rc:clipPush'](), false); assert.equal(await A.h['rc:clipPull'](), false)
  await sleep(200)
  assert.equal(B.clipboard.text, 'privado')
})

test('portapapeles por la red: casilla desmarcada en el diálogo = sin portapapeles aunque el ajuste esté activo', async () => {
  const { A, B } = await duo(undefined, { rcClipboard: true })
  assert.equal(await A.h['rc:request'](B.node.id), true)
  await until(() => B.log.dialogs.length === 1, 5000)
  B.log.dialogs[0].resolve({ response: 0, checkboxChecked: false })
  await until(() => A.last('client')?.state === 'active', 8000)
  assert.equal(A.last('client').clip, false)
  A.clipboard.text = 'x'
  assert.equal(await A.h['rc:clipPush'](), false)
})
