'use strict'
// El cableado de los servidores de juego (src/main/gamemain.js) con nodos y ventana de confirmación de mentira, y el servidor falso de
// verdad (procesos y puertos reales). Lo que importa: abrir un servidor a la sala se pregunta UNA vez por servidor con la ventana del
// proceso principal, ningún IPC puede dar ese permiso, y todo se cierra solo cuando el servidor se apaga o la persona lo quita.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createGameMain } = require('../src/main/gamemain')

process.env.HUMBLECHAT_FAKE_GAME_PORT = String(40000 + Math.floor(Math.random() * 20000)) // su propio rango: varios archivos corren a la vez
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000, what = 'condición') {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('tiempo agotado esperando: ' + what); await sleep(25) }
}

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
    stopShare(sid) { return this.shares.delete(sid) }
  }
  return { room: { id, name }, node: { ports }, created }
}

function setup({ answer = true, rooms = [fakeRoom()], active = 'sala1' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-gm-'))
  const asked = []
  const sent = []
  const handlers = {}
  const env = { ...process.env, HUMBLECHAT_FAKE_GAME: '1', HUMBLECHAT_GAMES_LIMITS: JSON.stringify({ START_MS: 8000, STOP_MS: 3000, KILL_MS: 1000, POLL_MS: 200 }) }
  const ctl = { answer, rooms, active }
  const g = createGameMain({
    electron: { shell: { openPath: async () => '' } },
    consent: { ask: async (spec) => { asked.push(spec); return { ok: typeof ctl.answer === 'function' ? ctl.answer(spec) : ctl.answer, checked: false } } },
    dataDir, env,
    getEntries: () => ctl.rooms, getRoomId: () => ctl.active, send: (t, m) => sent.push([t, m]), log: () => {}
  })
  g.register((name, fn) => { handlers[name] = async (...a) => fn({}, ...a) }) // como ipcMain.handle: siempre asíncrono
  return { g, dataDir, asked, sent, handlers, ctl }
}
const running = (g, id) => g.host.view(id)?.status === 'running'
const mk = (h, o = {}) => h['gs:create']({ game: 'minecraft', name: 'Nuestro mundo', eula: true, ...o })

test('crear con «abrir a la sala»: al encenderse pregunta UNA vez con la ventana del proceso principal y abre con confirmed:true', async () => {
  const room = fakeRoom()
  const { g, asked, handlers, sent } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    assert.equal(v.status, 'preparing'); assert.equal(v.open, true); assert.equal(v.consented, false)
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
    // si más tarde pide abrirlo a mano, se pregunta otra vez (aún no hay permiso guardado)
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

test('ningún IPC puede dar el permiso: gs:open solo cambia «open» y gs:create ignora consented/open falsos', async () => {
  const room = fakeRoom()
  const { g, asked, handlers } = setup({ answer: false, rooms: [room] })
  try {
    const v = await mk(handlers, { share: false, consented: true, open: true, port: 22, room: 'otra' })
    assert.equal(g.host.get(v.id).consented, false)
    assert.equal(g.host.get(v.id).room, 'sala1')
    assert.notEqual(g.host.get(v.id).port, 22)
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
      assert.deepEqual(await handlers['gs:logs'](bad), [])
      assert.equal(await handlers['gs:cancel'](bad), false)
    }
    await assert.rejects(() => handlers['gs:create'](null), /no válidos/)
    await assert.rejects(() => handlers['gs:create']({ game: 'minecraft', name: 'x', eula: 'true' }), /condiciones de uso/)
  } finally { await g.shutdown() }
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
    const again = fakeRoom() // misma sala, nodo nuevo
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

test('quitar un servidor cierra su compartido y borra lo suyo; el puerto de un servidor encendido no se «descubre» como ajeno', async () => {
  const room = fakeRoom()
  const { g, handlers, dataDir } = setup({ rooms: [room] })
  try {
    const v = await mk(handlers)
    await until(() => room.node.ports.shares.size === 1, 12000, 'abierto')
    assert.ok(g.managedPorts().has(g.host.view(v.id).port))
    assert.equal(g.busy(), true)
    assert.equal(await handlers['gs:remove'](v.id), true)
    assert.equal(room.node.ports.shares.size, 0)
    assert.equal(fs.existsSync(path.join(dataDir, 'gameservers', 'servers', v.id)), false)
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

test('gs:state enseña los juegos, el ajuste de memoria y los servidores; gs:versions no lanza aunque no haya red', async () => {
  const { g, handlers } = setup()
  const s = await handlers['gs:state']()
  assert.equal(s.games[0].id, 'minecraft'); assert.match(s.games[0].eulaUrl, /^https:\/\//)
  assert.ok(s.sys.ramDefaultMb >= 1024); assert.deepEqual(s.servers, []); assert.equal(s.roomId, 'sala1')
  assert.deepEqual(await handlers['gs:versions']('nada'), { latest: null, list: [] })
  assert.deepEqual(await handlers['gs:versions'](42), { latest: null, list: [] })
  await g.shutdown()
})
