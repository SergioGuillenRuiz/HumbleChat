'use strict'
// El cableado de los servidores de juego propios (src/main/gamemain.js) con nodos, diálogos y ventana de confirmación de mentira, y el
// servidor falso de verdad (procesos y puertos reales). Lo que importa: la carpeta y el archivo los elige la persona con el diálogo del
// SISTEMA (la interfaz no puede dar rutas), abrir un servidor a la sala se pregunta UNA vez con la ventana del proceso principal, ningún
// IPC puede dar ese permiso, y todo se cierra solo cuando el servidor se apaga o la persona lo quita.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createGameMain } = require('../src/main/gamemain')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what); await sleep(25) }
}
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

/** Una sala de mentira con su `node.ports` (lo mínimo que usa gamemain). */
function fakeRoom(id = 'sala1', name = 'Los de siempre') {
  const created = []
  const ports = {
    shares: new Map(), n: 0,
    async create(o, opts) {
      if (this.fail) throw new Error(this.fail)
      const made = o.protos.map((proto) => { const s = { id: 'share' + ++this.n, proto, port: o.port, name: o.name }; this.shares.set(s.id, s); return s })
      created.push({ o, opts })
      return made
    },
    stopShare(sid) { return this.shares.delete(sid) },
    access: [],
    setAccess(sid, a) { this.access.push({ sid, ...a }); return this.shares.has(sid) },
    snapshot() { return { shares: [...this.shares.values()].map((x) => ({ id: x.id, peers: this.peers || [] })) } }
  }
  return { room: { id, name }, node: { ports }, created }
}

/** La carpeta de un servidor de Minecraft de mentira (el juego es el servidor falso, pero la carpeta se analiza como una de verdad). */
function serverFolder({ eula = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-gm-srv-'))
  fs.writeFileSync(path.join(dir, 'server.jar'), 'x')
  fs.writeFileSync(path.join(dir, 'server.properties'), 'motd=hola\n')
  if (eula) fs.writeFileSync(path.join(dir, 'eula.txt'), 'eula=true\n')
  return dir
}

function setup({ answer = true, rooms = [fakeRoom()], active = 'sala1', folder = serverFolder(), dialog, limits = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-gm-'))
  const asked = []
  const sent = []
  const handlers = {}
  const env = { ...process.env, HUMBLECHAT_FAKE_GAME: '1', HUMBLECHAT_GAMES_LIMITS: JSON.stringify({ START_MS: 8000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200, ...limits }) }
  if (!dialog) env.HUMBLECHAT_GS_PICK_DIR = folder
  const ctl = { answer, rooms, active }
  const g = createGameMain({
    electron: { shell: { openPath: async () => '' }, dialog },
    consent: { ask: async (spec) => { asked.push(spec); return { ok: typeof ctl.answer === 'function' ? ctl.answer(spec) : ctl.answer, checked: false } } },
    dataDir, env,
    getEntries: () => ctl.rooms, getRoomId: () => ctl.active, send: (t, m) => sent.push([t, m]), log: () => {}
  })
  g.register((name, fn) => { handlers[name] = async (...a) => fn({}, ...a) }) // como ipcMain.handle: siempre asíncrono
  return { g, dataDir, asked, sent, handlers, ctl, folder, env }
}
const running = (g, id) => g.host.view(id)?.status === 'running'
/** Lo que haría la persona: elegir carpeta, dejar el archivo propuesto, ponerle nombre y crear. */
async function mk(h, o = {}) {
  const view = await h['gs:pick']()
  return h['gs:create']({ pick: view.pick, cand: 0, name: 'Nuestro mundo', eula: true, port: await freePort(), ...o })
}

test('elegir carpeta: se reconoce Minecraft, se propone el server.jar, y a la interfaz NO le llegan rutas de archivos', async () => {
  const { handlers, folder } = setup({ folder: serverFolder({ eula: true }) })
  const v = await handlers['gs:pick']()
  assert.equal(v.game.id, 'minecraft'); assert.equal(v.game.port, 25565); assert.equal(v.eula, true)
  assert.deepEqual(v.candidates, [{ n: 0, rel: 'server.jar', kind: 'jar' }])
  assert.equal(v.dir, folder)
  assert.ok(!JSON.stringify(v.candidates).includes(os.tmpdir()), 'los candidatos solo traen nombres relativos')
  assert.match(v.pick, /^[0-9a-f]{16}$/)
  assert.equal(typeof v.needsJava, 'boolean')
})

test('si la persona cierra el diálogo, no pasa nada (null)', async () => {
  const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
  const { handlers } = setup({ dialog })
  assert.equal(await handlers['gs:pick'](), null)
  const { handlers: h2 } = setup({ dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(os.tmpdir(), 'no-existe-xyz')] }) } })
  await assert.rejects(h2['gs:pick'](), /No he podido mirar esa carpeta: ya no existe/)
})

test('el diálogo del sistema se abre sobre la ventana de Pchat y pide una carpeta', async () => {
  const calls = []
  const dialog = { showOpenDialog: async (...a) => { calls.push(a); return { canceled: false, filePaths: [serverFolder()] } } }
  const { handlers } = setup({ dialog })
  await handlers['gs:pick']()
  assert.deepEqual(calls[0][1].properties, ['openDirectory'])
})

test('crear con «abrir a la sala»: al encenderse pregunta UNA vez con la ventana del proceso principal y abre con confirmed:true', async () => {
  const room = fakeRoom()
  const { g, asked, handlers, sent } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    assert.equal(v.status, 'starting'); assert.equal(v.open, true); assert.equal(v.consented, false); assert.equal(v.gameName, 'Minecraft')
    await until(() => room.created.length === 1, 12000, 'abierto a la sala')
    assert.equal(asked.length, 1)
    assert.match(asked[0].question, /«Nuestro mundo»/); assert.match(asked[0].lead, /Los de siempre/); assert.equal(asked[0].icon, 'server')
    assert.match(asked[0].chip, /Minecraft · puerto \d+/)
    const { o, opts } = room.created[0]
    assert.deepEqual(opts, { confirmed: true })
    assert.equal(o.all, true); assert.deepEqual(o.protos, ['tcp']); assert.equal(o.port, g.host.view(v.id).port)
    assert.equal(g.host.get(v.id).consented, true)
    const st = (await handlers['gs:state']()).servers[0]
    assert.equal(st.shared, true); assert.equal(st.roomName, 'Los de siempre')
    assert.ok(sent.some(([t, m]) => t === 'gs' && m.ev.kind === 'shared'))
    assert.ok(sent.some(([t, m]) => t === 'gs' && m.ev.kind === 'ready'))
    // apagar → se cierra el compartido; encender otra vez → se abre SIN volver a preguntar
    await handlers['gs:stop'](v.id)
    await until(() => room.node.ports.shares.size === 0, 6000, 'cerrado al apagar')
    await handlers['gs:start'](v.id)
    await until(() => room.created.length === 2, 12000, 'abierto otra vez')
    assert.equal(asked.length, 1, 'no vuelve a preguntar')
  } finally { await g.shutdown() }
})

test('si la persona dice «ahora no»: el servidor sigue encendido pero NO se abre, y no queda recordado el permiso', async () => {
  const room = fakeRoom()
  const { g, asked, handlers } = setup({ answer: false, rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => asked.length === 1, 12000, 'pregunta')
    await until(() => g.host.get(v.id).open === false, 4000, 'queda cerrado')
    assert.equal(running(g, v.id), true)
    assert.equal(room.created.length, 0); assert.equal(g.host.get(v.id).consented, false)
    await sleep(300)
    assert.equal(asked.length, 1, 'no insiste')
    g.host.mark(v.id, { open: false })
    await handlers['gs:open'](v.id, true)
    await until(() => asked.length === 2, 4000, 'pregunta otra vez')
  } finally { await g.shutdown() }
})

test('crear con share:false no abre nada ni pregunta', async () => {
  const room = fakeRoom()
  const { g, asked, handlers } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers, { share: false })
    await until(() => running(g, v.id), 12000, 'encendido')
    await sleep(500)
    assert.equal(asked.length, 0); assert.equal(room.created.length, 0)
  } finally { await g.shutdown() }
})

test('ningún IPC puede dar el permiso ni colar rutas: gs:create ignora consented/open/file/dir/kind falsos y gs:open solo cambia «open»', async () => {
  const room = fakeRoom()
  const { g, asked, handlers, folder } = setup({ answer: false, rooms: [room] })
  try {
    const v = await mk(handlers, { share: false, consented: true, open: true, room: 'otra', file: '/bin/sh', dir: '/', kind: 'exe', cmd: 'rm -rf /', game: 'minecraft' })
    const rec = g.host.get(v.id)
    assert.equal(rec.consented, false); assert.equal(rec.room, 'sala1'); assert.equal(rec.dir, fs.realpathSync(folder) === folder ? folder : rec.dir)
    assert.equal(rec.file, path.join(folder, 'server.jar')); assert.equal(rec.kind, 'jar'); assert.deepEqual(rec.args, [])
    await handlers['gs:open'](v.id, 'sí') // lo que no es exactamente true = cerrar
    assert.equal(g.host.get(v.id).open, false)
    await until(() => running(g, v.id), 12000, 'encendido')
    await handlers['gs:open'](v.id, true)
    await until(() => asked.length === 1, 4000, 'aun así se pregunta')
    assert.equal(room.created.length, 0, 'y con un «no» no se abre')
    // los parámetros de cualquier IPC se validan
    for (const bad of [undefined, null, 5, '../x', 'ZZZZZZZZZZZZ', {}]) {
      await assert.rejects(() => handlers['gs:start'](bad), /no válidos/)
      await assert.rejects(() => handlers['gs:stop'](bad), /no válidos/)
      await assert.rejects(() => handlers['gs:remove'](bad), /no válidos/)
      await assert.rejects(() => handlers['gs:open'](bad, true), /ya no existe/)
      await assert.rejects(() => handlers['gs:folder'](bad), /ya no existe/)
      assert.deepEqual(await handlers['gs:logs'](bad), { run: 0, next: 0, lines: [], reset: true })
    }
    for (const bad of [null, 5, 'x', { pick: 'no-existe' }, { pick: 5 }, {}]) await assert.rejects(() => handlers['gs:create'](bad), /no válidos|Vuelve a elegir/)
    const pk = (await handlers['gs:pick']()).pick
    for (const cand of [undefined, -1, 99, '0', 1.5, null]) await assert.rejects(() => handlers['gs:create']({ pick: pk, cand, name: 'x', eula: true }), /Elige el archivo/)
    await assert.rejects(() => handlers['gs:pickFile']('no-existe'), /Vuelve a elegir/)
  } finally { await g.shutdown() }
})

test('el EULA de Minecraft: solo vale un «sí» de verdad (true) y, aceptado una vez, la carpeta ya lo recuerda', async () => {
  const { g, handlers, folder } = setup({ rooms: [fakeRoom()] })
  try {
    await assert.rejects(async () => mk(handlers, { eula: 'true', share: false }), /condiciones de uso/)
    await assert.rejects(async () => mk(handlers, { eula: 1, share: false }), /condiciones de uso/)
    assert.equal(fs.existsSync(path.join(folder, 'eula.txt')), false, 'sin aceptarlo no se escribe eula.txt')
    assert.equal((await handlers['gs:pick']()).eula, false)
    await mk(handlers, { share: false })
    await until(() => fs.existsSync(path.join(folder, 'eula.txt')), 6000, 'eula.txt escrito al arrancar')
    assert.equal((await handlers['gs:pick']()).eula, true, 'la próxima vez, la interfaz ni lo pregunta')
  } finally { await g.shutdown() }
})

test('argumentos escritos a mano: se pide confirmación con la orden completa; sin «sí» no se crea nada; sin argumentos no se pregunta', async () => {
  const { g, asked, handlers, folder } = setup({ answer: false, rooms: [fakeRoom()] })
  try {
    await assert.rejects(mk(handlers, { share: false, args: '-xyz "a b"' }), /Cancelado/)
    assert.equal(g.host.list().length, 0)
    assert.equal(asked.length, 1)
    assert.equal(asked[0].icon, 'server'); assert.match(asked[0].question, /Nuestro mundo/); assert.match(asked[0].chip, /tu equipo/)
    assert.ok(asked[0].points.some((p) => p.t.includes(path.join(folder, 'server.jar')) && p.t.includes('-xyz "a b"')), 'enseña la orden entera: ' + JSON.stringify(asked[0].points))
    assert.equal(asked[0].confirm, 'Arrancar'); assert.equal(asked[0].cancel, 'Cancelar')
    await assert.rejects(mk(handlers, { share: false, args: '-a "sin cerrar' }), /comillas/)
    asked.length = 0
    const v = await mk(handlers, { share: false })
    assert.equal(asked.length, 0, 'sin argumentos no hay nada que confirmar'); assert.deepEqual(g.host.get(v.id).args, [])
  } finally { await g.shutdown() }
  const ok = setup({ answer: true, rooms: [fakeRoom()] })
  try {
    const v = await mk(ok.handlers, { share: false, args: '-mundo "Mi mundo"' })
    assert.deepEqual(ok.g.host.get(v.id).args, ['-mundo', 'Mi mundo'])
  } finally { await ok.g.shutdown() }
})

test('«elegir otro archivo»: lo elige el diálogo del sistema y se añade a las opciones de ESA carpeta; la interfaz no puede dar una ruta', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-gm-otro-'))
  const inside = serverFolder()
  fs.writeFileSync(path.join(inside, 'arranque.jar'), 'x')
  const s = setup({ folder: inside, rooms: [fakeRoom()] })
  try {
    const v = await s.handlers['gs:pick']()
    s.env.HUMBLECHAT_GS_PICK_FILE = path.join(inside, 'arranque.jar')
    const v2 = await s.handlers['gs:pickFile'](v.pick, '/etc/passwd') // un segundo argumento de la interfaz se ignora
    assert.equal(v2.candidates[0].rel, 'arranque.jar'); assert.equal(v2.candidates[0].kind, 'jar')
    assert.ok(v2.candidates.some((c) => c.rel === 'server.jar'))
    fs.writeFileSync(path.join(other, 'fuera.jar'), 'x')
    s.env.HUMBLECHAT_GS_PICK_FILE = path.join(other, 'fuera.jar')
    const v3 = await s.handlers['gs:pickFile'](v.pick)
    assert.equal(v3.candidates[0].rel, 'fuera.jar', 'de fuera de la carpeta solo se enseña el nombre')
    assert.ok(!JSON.stringify(v3).includes(other))
    const made = await s.handlers['gs:create']({ pick: v.pick, cand: 0, name: 'x', eula: true, share: false, port: await freePort() })
    assert.equal(s.g.host.get(made.id).file, path.join(other, 'fuera.jar'))
    if (process.platform === 'win32') { s.env.HUMBLECHAT_GS_PICK_FILE = path.join(other, 'notas.txt'); await assert.rejects(s.handlers['gs:pickFile'](v.pick), /no sirve para arrancar/) }
  } finally { await s.g.shutdown() }
})

test('si la persona deja de compartirlo desde «Jugar juntos», se respeta (no se reabre solo)', async () => {
  const room = fakeRoom()
  const { g, asked, handlers } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => room.node.ports.shares.size === 1, 12000, 'abierto')
    room.node.ports.shares.clear() // «Dejar de compartir» en la otra pantalla
    await until(() => g.host.get(v.id).open === false, 8000, 'se respeta')
    await sleep(500)
    assert.equal(room.created.length, 1); assert.equal(asked.length, 1)
    assert.equal(running(g, v.id), true, 'el servidor sigue encendido')
  } finally { await g.shutdown() }
})

test('si la sala se reinicia (otro nodo), el compartido se vuelve a abrir sin preguntar', async () => {
  const room = fakeRoom()
  const { g, asked, handlers, ctl } = setup({ rooms: [room] })
  try {
    await mk(handlers)
    await until(() => room.created.length === 1, 12000, 'abierto')
    const again = fakeRoom()
    ctl.rooms = [again]
    await until(() => again.created.length === 1, 8000, 'reabierto en el nodo nuevo')
    assert.equal(asked.length, 1)
  } finally { await g.shutdown() }
})

test('un fallo al abrir (aún no te han admitido, etc.) se enseña y el servidor sigue; sin sala no se puede crear', async () => {
  const room = fakeRoom(); room.node.ports.fail = 'Aún no te han admitido en la sala.'
  const { g, handlers, ctl } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => g.state().servers[0].shareError, 12000, 'error de compartido')
    assert.match(g.state().servers[0].shareError, /admitido/)
    assert.equal(running(g, v.id), true)
    ctl.active = null
    await assert.rejects(() => mk(handlers, { name: 'otro' }), /Abre primero una sala/)
  } finally { await g.shutdown() }
})

test('quitar un servidor cierra su compartido y lo olvida, pero NO borra su carpeta; su puerto no se «descubre» como ajeno mientras está encendido', async () => {
  const room = fakeRoom()
  const { g, handlers, folder } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => room.node.ports.shares.size === 1, 12000, 'abierto')
    assert.ok(g.managedPorts().has(g.host.view(v.id).port))
    assert.equal(g.busy(), true)
    assert.equal(await handlers['gs:remove'](v.id), true)
    assert.equal(room.node.ports.shares.size, 0)
    assert.ok(fs.existsSync(path.join(folder, 'server.jar')), 'la carpeta del servidor sigue ahí')
    assert.equal(g.managedPorts().size, 0)
    assert.equal(g.busy(), false)
  } finally { await g.shutdown() }
})

test('shutdown (cerrar Pchat): apaga los servidores y suelta lo compartido', async () => {
  const room = fakeRoom()
  const { g, handlers } = setup({ rooms: [room] })
  const v = await mk(handlers)
  await until(() => room.node.ports.shares.size === 1, 12000, 'abierto')
  const port = g.host.view(v.id).port
  await g.shutdown()
  assert.equal(g.host.view(v.id).status, 'stopped'); assert.equal(room.node.ports.shares.size, 0)
  assert.equal(await until(async () => require('../src/core/gamehost').portFree(port), 3000, 'puerto liberado'), true)
})

test('gs:state enseña el catálogo de juegos, el ajuste de memoria y los servidores', async () => {
  const { g, handlers } = setup()
  const s = await handlers['gs:state']()
  assert.equal(s.games[0].id, 'minecraft'); assert.match(s.games[0].eulaUrl, /^https:\/\//); assert.ok(s.games.length > 5)
  assert.ok(s.games.every((x) => x.id && x.name && Number.isInteger(x.port) && Array.isArray(x.protos)))
  assert.ok(s.sys.ramDefaultMb >= 1024); assert.deepEqual(s.servers, []); assert.equal(s.roomId, 'sala1')
  await g.shutdown()
})

// ───────────── Instalación automática (un «Mojang» local) ─────────────
const http = require('node:http')
const crypto = require('node:crypto')
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex')

/** Un Mojang de mentira con una versión «1.99» cuyo servidor es un .jar con las marcas de un servidor de Minecraft y un Java que dice ser 99. */
async function fakeMojang({ javaBody } = {}) {
  const routes = {}
  const srv = http.createServer((q, r) => { const f = routes[q.url]; if (!f) { r.statusCode = 404; return r.end() } r.end(f) })
  await new Promise((res) => srv.listen(0, '127.0.0.1', res))
  const origin = `http://127.0.0.1:${srv.address().port}`
  // un zip mínimo con net/minecraft/bundler/x: lo justo para que Pchat lo reconozca como servidor de Minecraft
  const name = Buffer.from('net/minecraft/bundler/Main.class')
  const lf = Buffer.alloc(30); lf.writeUInt32LE(0x04034b50, 0); lf.writeUInt16LE(20, 4); lf.writeUInt16LE(name.length, 26)
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(name.length, 28)
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
  const cdOff = lf.length + name.length
  eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(cdOff, 16)
  const jar = Buffer.concat([lf, name, cd, name, eocd])
  const java = javaBody || Buffer.from('#!/bin/sh\necho \'openjdk version "99.0.3"\' >&2\n')
  const man = Buffer.from(JSON.stringify({ files: { bin: { type: 'directory' }, 'bin/java': { type: 'file', executable: true, downloads: { raw: { sha1: sha1(java), size: java.length, url: origin + '/d/java' } } } } }))
  const vj = Buffer.from(JSON.stringify({ downloads: { server: { sha1: sha1(jar), size: jar.length, url: origin + '/d/server.jar' } }, javaVersion: { component: 'java-runtime-delta', majorVersion: 99 } })) // «99»: ningún Java del equipo de pruebas sirve, así que se instala el de mentira
  routes['/d/server.jar'] = jar; routes['/d/java'] = java; routes['/m.json'] = man; routes['/vj.json'] = vj
  routes['/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json'] = JSON.stringify({ linux: { 'java-runtime-delta': [{ manifest: { sha1: sha1(man), size: man.length, url: origin + '/m.json' } }] }, 'windows-x64': { 'java-runtime-delta': [{ manifest: { sha1: sha1(man), size: man.length, url: origin + '/m.json' } }] } })
  routes['/mc/game/version_manifest_v2.json'] = JSON.stringify({ latest: { release: '1.99' }, versions: [{ id: '1.99', type: 'release', url: origin + '/vj.json', sha1: sha1(vj) }] })
  return { origin, close: () => srv.close() }
}

test('instalar Minecraft: versiones → baja servidor y Java → la carpeta queda lista como si la hubiera traído la persona', { skip: process.platform === 'win32' }, async () => {
  const moj = await fakeMojang()
  try {
    const t = setup({ folder: serverFolder() })
    // setup() ya creó un gamemain con su env; se rehace uno con el Mojang falso y SIN Java en el equipo
    const env = { ...t.env, HUMBLECHAT_MOJANG_TEST: JSON.stringify({ meta: moj.origin, origins: [moj.origin] }), PATH: '/nonexistent', JAVA_HOME: '' }
    const handlers = {}
    const g = createGameMain({ electron: { shell: { openPath: async () => '' } }, consent: { ask: async () => ({ ok: true }) }, dataDir: t.dataDir, env, getEntries: () => t.ctl.rooms, getRoomId: () => 'sala1', send: (ty, m) => t.sent.push([ty, m]), log: () => {} })
    g.register((name, fn) => { handlers[name] = async (...a) => fn({}, ...a) })
    const v = await handlers['gs:versions']()
    assert.equal(v.latest, '1.99')
    await assert.rejects(handlers['gs:install']({ game: 'terraria', version: '1.99' }), /no válidos/)
    await assert.rejects(handlers['gs:install']({ game: 'minecraft', version: '../x' }), /Versión/)
    const view = await handlers['gs:install']({ game: 'minecraft', version: '1.99' })
    assert.equal(view.game.id, 'minecraft')
    assert.deepEqual(view.installed, { version: '1.99' })
    assert.equal(view.candidates[0].rel, 'server.jar')
    assert.equal(view.java?.major, 99, 'encuentra el Java que acaba de instalar')
    assert.ok(!JSON.stringify(view.candidates).includes(t.dataDir), 'los candidatos solo traen nombres relativos')
    assert.ok(fs.existsSync(path.join(t.dataDir, 'gameservers', 'runtime', 'java-runtime-delta', 'bin', 'java')))
    assert.equal((await handlers['gs:state']()).install, null)
    // sigue como cualquier carpeta: se puede crear el servidor con esa elección
    const made = await handlers['gs:create']({ pick: view.pick, cand: 0, name: 'Instalado', eula: true, port: await freePort(), share: false })
    assert.equal(made.gameName, 'Minecraft')
    await g.shutdown()
  } finally { moj.close() }
})

test('instalar Minecraft: si falla la descarga no queda carpeta a medias ni «instalando»', { skip: process.platform === 'win32' }, async () => {
  const moj = await fakeMojang()
  try {
    const t = setup()
    const handlers = {}
    const g = createGameMain({ electron: { shell: { openPath: async () => '' } }, consent: { ask: async () => ({ ok: true }) }, dataDir: t.dataDir, env: { ...t.env, HUMBLECHAT_MOJANG_TEST: JSON.stringify({ meta: moj.origin + '/roto', origins: [moj.origin] }) }, getEntries: () => t.ctl.rooms, getRoomId: () => 'sala1', send: () => {}, log: () => {} })
    g.register((name, fn) => { handlers[name] = async (...a) => fn({}, ...a) })
    await assert.rejects(handlers['gs:install']({ game: 'minecraft', version: '1.99' }), /Mojang/)
    const dir = path.join(t.dataDir, 'gameservers', 'servers')
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [])
    assert.equal((await handlers['gs:state']()).install, null)
    await g.shutdown()
  } finally { moj.close() }
})


// ═════════════ administración: acceso, consola, archivos, copias, políticas ═════════════
const HEXA = 'a'.repeat(64); const HEXB = 'b'.repeat(64)

test('quién puede entrar: «solo algunos» estrecha lo abierto (nunca lo amplía), «solo yo» lo cierra y «toda la sala» lo reabre sin volver a preguntar', async () => {
  const room = fakeRoom()
  const { g, asked, handlers } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => room.created.length === 1, 12000, 'abierto')
    assert.equal(room.created[0].o.all, true, 'siempre se abre a toda la sala (lo que se confirmó)')
    assert.deepEqual(room.node.ports.access.at(-1), { sid: 'share1', all: true, allow: [] })
    const v2 = await handlers['gs:access'](v.id, { mode: 'list', allow: [HEXA, 'no-valido', HEXA, 5] })
    assert.deepEqual(v2.access, { mode: 'list', allow: [HEXA] })
    await until(() => room.node.ports.access.some((a) => a.all === false && a.allow.length === 1 && a.allow[0] === HEXA), 4000, 'se estrecha')
    await handlers['gs:access'](v.id, { mode: 'list', allow: [] })
    await until(() => room.node.ports.shares.size === 0, 4000, 'nadie más: se cierra')
    assert.equal((await handlers['gs:state']()).servers[0].shared, false)
    await handlers['gs:access'](v.id, { mode: 'all' })
    await until(() => room.created.length === 2, 8000, 'vuelve a abrirse')
    assert.equal(asked.length, 1, 'sin volver a preguntar'); assert.equal(room.created[1].o.all, true)
    await handlers['gs:access'](v.id, { mode: 'list', allow: [HEXB] })
    await until(() => room.node.ports.access.at(-1).allow[0] === HEXB && room.node.ports.access.at(-1).all === false, 4000)
    for (const bad of [null, 5, 'x', undefined]) await assert.rejects(() => handlers['gs:access'](v.id, bad), /no válidos/)
    await assert.rejects(() => handlers['gs:access']('zz', { mode: 'all' }), /ya no existe/)
  } finally { await g.shutdown() }
})

test('los IPC nuevos validan todo: ids, tipos, órdenes, rutas, opciones y nombres de copia hostiles', async () => {
  const { g, handlers } = setup({ rooms: [fakeRoom()] })
  try {
    const v = await mk(handlers, { share: false })
    await until(() => running(g, v.id), 12000, 'encendido')
    for (const bad of [undefined, null, 5, 'x', {}, '../x', 'ZZZZZZZZZZZZ', '0123456789ab']) {
      for (const [name, args] of [['gs:command', ['list']], ['gs:edit', [{}]], ['gs:policy', [{}]], ['gs:access', [{}]], ['gs:players', []], ['gs:player', ['kick', 'a']], ['gs:options', []], ['gs:optionsSet', [{}]], ['gs:files', ['']], ['gs:fileRead', ['a']], ['gs:worlds', []], ['gs:backups', []], ['gs:backupCreate', []], ['gs:backupDelete', ['x']], ['gs:backupFolder', []], ['gs:backupRestore', ['x']]])
        await assert.rejects(() => handlers[name](bad, ...args), /ya no existe/, name + ' ' + JSON.stringify(bad))
    }
    // consola
    assert.equal(await handlers['gs:command'](v.id, '/say hola'), true); await until(() => g.host.logs(v.id).some((l) => /\[Server\] hola/.test(l)), 4000)
    for (const bad of [5, null, {}, '', 'a\nb', 'x'.repeat(300)]) await assert.rejects(() => handlers['gs:command'](v.id, bad), /Escribe|no vale/, JSON.stringify(bad))
    // acciones de jugador: nombres y acciones estrictos
    for (const [a, n] of [['kick', 'a b'], ['kick', 5], [5, 'a'], ['rm -rf', 'a'], ['kick', 'a;stop']]) await assert.rejects(() => handlers['gs:player'](v.id, a, n), /nombre|Acción|no válidos/)
    // archivos: solo lectura y dentro de la carpeta
    const f = await handlers['gs:files'](v.id, ''); assert.ok(f.entries.some((e) => e.name === 'server.properties'))
    assert.ok(!JSON.stringify(f).includes(os.tmpdir()), 'sin rutas absolutas')
    for (const bad of ['..', '../..', '/etc', 'a\\b', 'a\0b', 5, {}]) { if (typeof bad === 'string') await assert.rejects(() => handlers['gs:files'](v.id, bad), /no vale|existe/, String(bad)); await assert.rejects(() => handlers['gs:fileRead'](v.id, bad), /no vale|existe|Elige/, String(bad)) }
    assert.equal((await handlers['gs:files'](v.id, 5)).rel, '', 'lo que no es una ruta se toma por la carpeta del servidor, nunca por otra')
    assert.match((await handlers['gs:fileRead'](v.id, 'server.properties')).text, /motd=hola/)
    // opciones
    await assert.rejects(() => handlers['gs:optionsSet'](v.id, { 'server-port': 1 }), /opción/); await assert.rejects(() => handlers['gs:optionsSet'](v.id, 5), /no válido/i)
    assert.ok((await handlers['gs:options'](v.id)).some((o) => o.k === 'pvp'))
    // editar/política: lo que no es del tipo esperado se ignora, no se cuela
    const e = await handlers['gs:edit'](v.id, { name: 'Otro', maxPlayers: '99', ramMb: 2048.5, port: 1, file: '/bin/sh', dir: '/' }); assert.equal(e.name, 'Otro'); assert.equal(e.maxPlayers, 10); assert.notEqual(e.ramMb, 2048.5)
    assert.notEqual(g.host.get(v.id).file, '/bin/sh'); assert.notEqual(g.host.get(v.id).dir, '/')
    const p = await handlers['gs:policy'](v.id, { autoRestart: true, backupKeep: 99, cmd: 'rm' }); assert.equal(p.policy.autoRestart, true); assert.equal(p.policy.backupKeep, 30); assert.ok(!('cmd' in p.policy))
    for (const bad of [null, 5, 'x']) { await assert.rejects(() => handlers['gs:policy'](v.id, bad), /no válidos/); await assert.rejects(() => handlers['gs:edit'](v.id, bad), /no válidos|ya no existe/) }
    // copias: nombres hostiles
    for (const bad of ['../../x.tar.gz', 'a', 5, null, '20240101-000000-manual.tar.gz']) { await assert.rejects(() => handlers['gs:backupDelete'](v.id, bad), /no existe/, String(bad)); await assert.rejects(() => handlers['gs:backupRestore'](v.id, bad), /Apaga|no existe/, String(bad)) }
  } finally { await g.shutdown() }
})

test('copias por IPC: crear con el servidor encendido (congela y descongela el guardado), listar, borrar, y restaurar solo apagado y tras la ventana de confirmación', async () => {
  const folder = serverFolder({ eula: true })
  fs.mkdirSync(path.join(folder, 'world')); fs.writeFileSync(path.join(folder, 'world', 'level.dat'), 'v1')
  const { g, asked, handlers, sent, ctl } = setup({ rooms: [fakeRoom()], folder })
  try {
    const v = await mk(handlers, { share: false })
    await until(() => running(g, v.id), 12000, 'encendido')
    const made = await handlers['gs:backupCreate'](v.id)
    assert.match(made.name, /-manual\.tar\.gz$/); assert.ok(made.files >= 2)
    const logs = g.host.logs(v.id); assert.ok(logs.includes('› save-off') && logs.includes('› save-all flush') && logs.includes('› save-on'), 'copia en caliente: congela y descongela: ' + logs.join('|'))
    assert.ok(logs.indexOf('› save-on') > logs.indexOf('› save-off'))
    assert.ok(sent.some(([t, m]) => t === 'gs' && m.ev.kind === 'backup' && m.ev.ok))
    const l = await handlers['gs:backups'](v.id); assert.equal(l.list.length, 1); assert.equal(l.busy, null)
    assert.equal((await handlers['gs:state']()).servers[0].backups.count, 1)
    fs.writeFileSync(path.join(folder, 'world', 'level.dat'), 'v2')
    await assert.rejects(() => handlers['gs:backupRestore'](v.id, made.name), /Apaga el servidor/)
    assert.equal(asked.filter((a) => /Restaurar/.test(a.title)).length, 0, 'ni siquiera pregunta con el servidor encendido')
    await handlers['gs:stop'](v.id)
    ctl.answer = (spec) => !/Restaurar/.test(spec.title)
    await assert.rejects(() => handlers['gs:backupRestore'](v.id, made.name), /Cancelado/)
    assert.equal(fs.readFileSync(path.join(folder, 'world', 'level.dat'), 'utf8'), 'v2', 'si la persona dice que no, no se toca nada')
    ctl.answer = true
    const r = await handlers['gs:backupRestore'](v.id, made.name); assert.ok(r.files >= 2)
    assert.equal(fs.readFileSync(path.join(folder, 'world', 'level.dat'), 'utf8'), 'v1')
    const ask = asked.find((a) => /Restaurar/.test(a.title)); assert.match(ask.question, /Nuestro mundo/); assert.equal(ask.cancel, 'Cancelar')
    const l2 = await handlers['gs:backups'](v.id); assert.ok(l2.list.some((x) => x.kind === 'previa'), 'quedó una copia previa para deshacer')
    await handlers['gs:backupDelete'](v.id, made.name); assert.equal((await handlers['gs:backups'](v.id)).list.some((x) => x.name === made.name), false)
    // quitar el servidor no borra la carpeta; con {backups:true} sí borra sus copias
    assert.equal(await handlers['gs:remove'](v.id, { backups: true }), true)
    assert.ok(fs.existsSync(path.join(folder, 'world', 'level.dat'))); assert.ok(!fs.existsSync(path.join(g.host.dir, 'backups', v.id)))
  } finally { await g.shutdown() }
})

test('políticas de copias: «al apagar» y «cada N horas» hacen copias solas, y se conservan solo las últimas', async () => {
  const folder = serverFolder({ eula: true }); fs.mkdirSync(path.join(folder, 'world')); fs.writeFileSync(path.join(folder, 'world', 'level.dat'), 'v')
  const { g, handlers } = setup({ rooms: [fakeRoom()], folder, limits: { MIN_MS: 100, POLICY_MS: 100 } })
  try {
    const v = await mk(handlers, { share: false })
    await handlers['gs:policy'](v.id, { backupOnStop: true, backupEveryH: 1, backupKeep: 2 }) // 1 «hora» = 6 s con MIN_MS 100
    await until(() => running(g, v.id), 12000, 'encendido')
    await until(async () => (await handlers['gs:backups'](v.id)).list.filter((b) => b.kind === 'auto').length >= 1, 15000, 'primera copia automática')
    await handlers['gs:stop'](v.id)
    await until(async () => (await handlers['gs:backups'](v.id)).list.length >= 2, 10000, 'copia al apagar')
    await sleep(1200)
    assert.ok((await handlers['gs:backups'](v.id)).list.filter((b) => b.kind === 'auto').length <= 2, 'solo las 2 últimas')
  } finally { await g.shutdown() }
})
