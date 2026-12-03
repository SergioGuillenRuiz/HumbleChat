'use strict'
// Recuperar la cuenta con amigos, de punta a punta con nodos reales: reparto, aceptación, copia al día, retirada, entrega con confirmación
// y aviso a la sala, y todo lo que un miembro hostil podría intentar.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const createTestnet = require('hyperdht/testnet')
const { ChatNode } = require('../src/core/node')
const { Vault } = require('../src/core/vault')
const { Recovery, LIMITS } = require('../src/core/recoverymgr')
const { RecoverySession } = require('../src/core/recoverysession')
const R = require('../src/core/recovery')
const backup = require('../src/core/backup')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-recm-'))
const waitFor = async (fn, ms = 20000, what = 'condición') => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(30) } throw new Error('timeout esperando: ' + what) }

let testnet
let key
const nodes = []
const sessions = []

/** Un equipo: nodo de la sala + gestor de recuperación enganchado igual que lo hace la aplicación. */
async function equipo(name, { rooms = [] } = {}) {
  const dir = tmp()
  const vault = new Vault(crypto.randomBytes(32))
  const n = new ChatNode({ dir, groupKey: key, dht: testnet.createNode(), vault, rediscover: { firstMs: 1000, maxMs: 2000, connectedMs: 60000 } })
  await n.start()
  n.setName(name) // se publica (los demás ven el nombre); identity.setName solo lo guardaría
  const list = rooms.length ? rooms : [{ key, name: 'Sala', epoch: 0 }]
  const mgr = new Recovery({ dir: n.identityDir, identityDir: n.identityDir, vault, getRooms: () => list, getNode: () => n })
  const ctx = { node: n, room: 'r1' }
  n.on('rcv', (from, d) => mgr.onMessage(ctx, from, d))
  n.on('peer-joined', (id) => mgr.peerJoined(ctx, id))
  n.mgr = mgr; n.rooms = list; n.vault = vault; n.offers = []
  mgr.on('offer', (o) => n.offers.push(o))
  nodes.push(n)
  return n
}
const mesh = () => nodes.every((n) => nodes.every((m) => m === n || n.peers.has(m.id)))
const dht = () => testnet.createNode()

test.before(async () => { testnet = await createTestnet(3); key = crypto.randomBytes(32).toString('hex') })
test.afterEach(async () => { for (const s of sessions.splice(0)) await s.stop().catch(() => {}); for (const n of nodes.splice(0)) await n.stop().catch(() => {}) })
test.after(async () => { await testnet.destroy() })

async function sala(n = 4) {
  const names = ['Ana', 'Beto', 'Carla', 'Dani', 'Eva', 'Fran', 'Gus']
  const out = []
  for (let i = 0; i < n; i++) out.push(await equipo(names[i]))
  await waitFor(mesh, 60000, 'malla completa')
  return out
}

/** Ana reparte entre `custodios` y todos aceptan. */
async function repartir(ana, custodios, t) {
  await ana.mgr.setup({ room: 'r1', custodians: custodios.map((c) => c.id), ...(t ? { t } : {}) })
  for (const c of custodios) {
    await waitFor(() => c.mgr.custodyView().pending.length === 1, 15000, c.identity.name + ' recibe la petición')
    assert.equal(c.mgr.accept(ana.id, ana.mgr.ownerView().set), true)
  }
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'todos guardan su parte')
}

test('reparto: los amigos ven la petición, aceptan y el dueño sabe que está listo; lo guardado no incluye secretos en la vista', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id], verified: {} })
  for (const c of [beto, carla, dani]) await waitFor(() => c.offers.length === 1, 15000, 'ofrecimiento a ' + c.identity.name)
  assert.equal(beto.offers[0].ownerName, 'Ana')
  assert.equal(ana.mgr.ownerView().ready, false, 'hasta que no aceptan, no está listo')
  assert.deepEqual(ana.mgr.ownerView().custodians.map((c) => c.st), ['wait', 'wait', 'wait'])
  const set = ana.mgr.ownerView().set
  assert.equal(beto.mgr.accept(ana.id, set), true)
  assert.equal(carla.mgr.decline(ana.id, set), true)
  assert.equal(dani.mgr.accept(ana.id, set), true)
  await waitFor(() => ana.mgr.ownerView().custodians.every((c) => c.st !== 'wait'), 15000, 'contestan')
  assert.deepEqual(ana.mgr.ownerView().custodians.map((c) => c.st), ['ok', 'no', 'ok'])
  assert.equal(ana.mgr.ownerView().ready, false, 'uno rechazó: no está completo')
  // vistas sin secretos
  const v = JSON.stringify([ana.mgr.ownerView(), beto.mgr.custodyView()])
  assert.ok(!v.includes(JSON.parse(JSON.stringify(ana.mgr.data.owner)).K), 'la clave K no sale en la vista')
  assert.ok(!v.includes(beto.mgr.data.custody[0].share), 'la parte no sale en la vista')
  // en disco, la parte está cifrada por el llavero del equipo (no en claro)
  const raw = fs.readFileSync(path.join(beto.identityDir, 'recovery.json'), 'latin1')
  assert.ok(!raw.includes(beto.mgr.data.custody[0].share), 'recovery.json no guarda la parte en claro')
  assert.ok(!fs.readFileSync(path.join(ana.identityDir, 'recovery.json'), 'latin1').includes(ana.mgr.data.owner.K), 'ni la clave K')
})

test('todo el recorrido: Ana pierde su equipo, un equipo nuevo pide ayuda y dos amigos le dan su parte (con aviso en la sala)', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  const session = new RecoverySession({ dht: dht() })
  sessions.push(session)
  const code = await session.start()
  // Beto: sin confirmación no entrega nada
  assert.equal(beto.mgr.confirmHelp, null)
  await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code, myName: 'Beto' }), /no se entrega nada/)
  assert.equal(session.packages.length, 0)
  let asked
  beto.mgr.confirmHelp = async (info) => { asked = info; return true }
  const r1 = await beto.mgr.help({ owner: ana.id, set, code, myName: 'Beto' })
  assert.equal(r1.done, false)
  assert.deepEqual([asked.ownerName, asked.t, asked.n, asked.inRoom], ['Ana', 2, 3, true])
  // se avisó a la sala (lo ven los demás, también Ana si sigue conectada)
  await waitFor(() => ana.history('general', { limit: 20 }).some((e) => /Beto está ayudando a Ana a recuperar su cuenta/.test(e.text)), 15000, 'aviso en la sala')
  carla.mgr.confirmHelp = async () => true
  const done = new Promise((r) => session.once('done', r))
  assert.equal((await carla.mgr.help({ owner: ana.id, code, myName: 'Carla' })).done, true) // «a ciegas»: quien ayuda dice a QUIÉN, no qué parte guarda (sin `set` entrega la más nueva de esa persona)
  const res = await done
  assert.equal(res.owner, ana.id)
  assert.equal(res.data.identity.name, 'Ana')
  const seed = ana.vault.readJson(path.join(ana.identityDir, 'identity.json'), 'identity').seed
  assert.equal(res.data.identity.seed, seed, 'es la misma identidad')
  assert.deepEqual(res.data.rooms.map((x) => x.key), [key])
  // y se puede aplicar a un equipo nuevo con la misma función que usa la restauración de copias
  const dir2 = tmp(); const vault2 = new Vault(crypto.randomBytes(32))
  const store = { has: () => false, add: (k) => ({ id: 'x', key: k }), setKey: () => {} }
  const applied = backup.applyBackup(res.data, { identityDir: dir2, store, vault: vault2 })
  assert.equal(applied.name, 'Ana')
  assert.equal(vault2.readJson(path.join(dir2, 'identity.json'), 'identity').seed, seed)
})

test('la entrega falla cerrada: con «no», con un código mal copiado o con un límite de intentos, no sale nada ni se avisa a la sala', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  const session = new RecoverySession({ dht: dht() })
  sessions.push(session)
  const code = await session.start()
  const avisos = () => ana.history('general', { limit: 50 }).filter((e) => /está ayudando/.test(e.text)).length
  // el diálogo dice que no (o devuelve algo que no es un «sí» estricto)
  for (const v of [false, undefined, null, 'true', 1, {}, { ok: true }]) {
    beto.mgr.helpBucket = new (require('../src/core/portproto').Bucket)(1, 10, 0)
    beto.mgr.confirmHelp = async () => v
    await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code }), /No has confirmado/, JSON.stringify(v))
  }
  beto.mgr.confirmHelp = async () => { throw new Error('el diálogo falló') }
  await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code }), /diálogo falló/)
  assert.equal(beto.mgr.helping, false, 'una ayuda fallida no deja el gestor bloqueado')
  // código mal copiado: se rechaza antes de preguntar nada y no gasta intentos
  let preguntas = 0
  beto.mgr.confirmHelp = async () => { preguntas++; return true }
  const mal = code.slice(0, 10) + (code[10] === 'A' ? 'B' : 'A') + code.slice(11)
  for (let i = 0; i < 6; i++) await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code: mal }), /no es correcto/)
  assert.equal(preguntas, 0)
  // una parte que no guardas, o de otra persona
  await assert.rejects(() => beto.mgr.help({ owner: carla.id, set, code }), /no tienes nada de la cuenta/)
  await assert.rejects(() => beto.mgr.help({ owner: ana.id, set: 'ab'.repeat(16), code }), /no tienes nada de la cuenta/)
  assert.equal(preguntas, 0)
  assert.equal(session.packages.length, 0, 'al equipo nuevo no llegó nada')
  assert.equal(avisos(), 0, 'y la sala no recibió ningún aviso')
  // límite de intentos: tres seguidos y después, esperar
  beto.mgr.helpBucket = new (require('../src/core/portproto').Bucket)(LIMITS.HELP_RATE, LIMITS.HELP_BURST, 0)
  beto.mgr.confirmHelp = async () => false
  for (let i = 0; i < LIMITS.HELP_BURST; i++) await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code }), /No has confirmado/)
  await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code }), /Demasiados intentos/)
  // dos ayudas a la vez: la segunda espera
  beto.mgr.helpBucket = new (require('../src/core/portproto').Bucket)(1, 10, 0)
  let release
  beto.mgr.confirmHelp = () => new Promise((r) => { release = r })
  const primera = beto.mgr.help({ owner: ana.id, set, code }).catch(() => {})
  await sleep(50)
  await assert.rejects(() => beto.mgr.help({ owner: ana.id, set, code }), /Ya hay una ayuda en marcha/)
  release(false)
  await primera
})

test('un amigo que ya salió de la sala donde guardó la parte puede ayudar igualmente (con la red de otra sala), sin aviso en aquella', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  const session = new RecoverySession({ dht: dht() })
  sessions.push(session)
  const code = await session.start()
  // Beto «dejó la sala» de Ana: ya no hay nodo para ella, pero conserva otra sala con red
  let preguntado
  beto.mgr.getNode = () => null
  beto.mgr.getAnyNode = () => beto
  beto.mgr.confirmHelp = async (info) => { preguntado = info; return true }
  const r = await beto.mgr.help({ owner: ana.id, set, code, myName: 'Beto' })
  assert.equal(r.done, false)
  assert.equal(preguntado.inRoom, false, 'el diálogo sabe que no se podrá avisar en la sala')
  assert.equal(session.packages.length, 1)
  assert.equal(ana.history('general', { limit: 50 }).some((e) => /está ayudando/.test(e.text)), false, 'sin la sala, no hay aviso')
  // sin ninguna red disponible, un error claro (después de preguntar, porque se podría haber conectado la red mientras)
  const carlaNoNet = carla
  carlaNoNet.mgr.getNode = () => null
  carlaNoNet.mgr.getAnyNode = () => null
  carlaNoNet.mgr.confirmHelp = async () => true
  await assert.rejects(() => carlaNoNet.mgr.help({ owner: ana.id, set, code, myName: 'Carla' }), /ninguna sala conectada/)
})

test('nadie puede guardar, cambiar ni borrar partes a nombre de otro: la identidad es la de la conexión', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  const pkgDeBeto = { ...(() => { const K = crypto.randomBytes(32); return R.makePackages({ owner: carla.id, t: 2, n: 3, blob: Buffer.alloc(200, 1), K }).packages[0] })() }
  // Beto intenta que Dani guarde una parte «de Carla»: el dueño tiene que ser quien manda
  beto.rcvSend(dani.id, { k: 'put', pkg: pkgDeBeto })
  await sleep(600)
  assert.equal(dani.mgr.custodyView().pending.length, 0, 'no se creó ninguna petición a nombre de Carla')
  // Beto intenta borrar y cambiar lo que Dani guarda de Ana
  beto.rcvSend(dani.id, { k: 'del', set })
  beto.rcvSend(dani.id, { k: 'upd', set, blob: Buffer.alloc(300, 9).toString('base64'), at: Date.now() + 1000 })
  await sleep(600)
  const it = dani.mgr.data.custody.find((x) => x.owner === ana.id)
  assert.ok(it, 'lo de Ana sigue guardado')
  assert.notEqual(it.blob, Buffer.alloc(300, 9).toString('base64'), 'y no se cambió')
  // Beto intenta aceptar/rechazar en nombre de Dani ante Ana: Ana no es dueña de nada con esa identidad
  const antes = JSON.stringify(ana.mgr.ownerView().custodians)
  beto.rcvSend(ana.id, { k: 'ack', set, ok: false }) // Beto SÍ es custodio de Ana: puede contestar por sí mismo (ya estaba ok)
  await sleep(400)
  assert.equal(JSON.stringify(ana.mgr.ownerView().custodians), antes, 'un «ack» fuera de turno no cambia nada')
  // Eva (que no es custodio de nadie) intenta contestar a Ana
  const eva = await equipo('Eva')
  await waitFor(mesh, 60000, 'Eva entra en la malla')
  eva.rcvSend(ana.id, { k: 'ack', set, ok: false })
  await sleep(600)
  assert.equal(ana.mgr.ownerView().ready, true, 'quien no es uno de mis amigos del reparto no puede estropearlo')
  // y mensajes basura repetidos acaban ignorándose, sin tumbar nada
  for (let i = 0; i < LIMITS.BAD_MSGS + 10; i++) eva.rcvSend(dani.id, { k: 'put', pkg: { x: i } })
  await sleep(500)
  assert.ok(dani.mgr._muted(eva.id))
  assert.ok(dani.peers.has(ana.id))
})

test('límites del custodio: una persona no puede llenarte la memoria ni el disco con peticiones', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  const vistas = []
  dani.mgr.on('offer', (o) => vistas.push(o))
  const K = crypto.randomBytes(32)
  const mk = (owner) => R.makePackages({ owner, t: 2, n: 3, blob: Buffer.alloc(300, 2), K: crypto.randomBytes(32) }).packages[0]
  for (let i = 0; i < 10; i++) ana.rcvSend(dani.id, { k: 'put', pkg: mk(ana.id) })
  await sleep(1000)
  assert.equal(dani.mgr.custodyView().pending.length, LIMITS.MAX_PER_OWNER, 'como mucho dos peticiones por persona')
  void K; void beto; void carla
  // una copia demasiado grande no pasa la validación
  ana.rcvSend(dani.id, { k: 'put', pkg: { ...mk(ana.id), blob: 'A'.repeat(R.LIMITS.MAX_BLOB_B64 + 1) } })
  await sleep(300)
  assert.equal(dani.mgr.custodyView().pending.length, LIMITS.MAX_PER_OWNER)
  // caducan sin contestar
  dani.mgr.now = () => Date.now() + LIMITS.PENDING_TTL_MS + 1000
  dani.mgr.sweep()
  assert.equal(dani.mgr.custodyView().pending.length, 0)
})

test('la copia se mantiene al día: cuando cambian tus llaves de sala, los amigos reciben la nueva (también el que estaba desconectado al volver)', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  assert.equal(ana.mgr.refresh(), false, 'sin cambios no se reenvía nada')
  ana.mgr.limits = { ...LIMITS, REFRESH_MIN_MS: 0 }
  // Dani se desconecta; Ana cambia de llave de sala (nueva época)
  const idDani = dani.id
  dani.peers.get(ana.id).close()
  ana.rooms[0] = { key: crypto.randomBytes(32).toString('hex'), name: 'Sala', epoch: 1 }
  assert.equal(ana.mgr.refresh(), true)
  await waitFor(() => beto.mgr.data.custody[0].blobAt === ana.mgr.data.owner.blobAt && carla.mgr.data.custody[0].blobAt === ana.mgr.data.owner.blobAt, 15000, 'Beto y Carla reciben la copia nueva')
  assert.equal(ana.mgr.refresh(), false)
  // Dani vuelve a conectar y se pone al día solo
  await waitFor(() => ana.peers.has(idDani) && dani.peers.has(ana.id), 40000, 'Dani vuelve')
  await waitFor(() => dani.mgr.data.custody[0].blobAt === ana.mgr.data.owner.blobAt, 20000, 'Dani recibe la copia nueva al volver')
  // lo recuperado es la copia NUEVA, con la época nueva
  const session = new RecoverySession({ dht: dht() })
  sessions.push(session)
  const code = await session.start()
  for (const c of [beto, carla]) { c.mgr.confirmHelp = async () => true; c.mgr.helpBucket = new (require('../src/core/portproto').Bucket)(1, 10, 0) }
  const done = new Promise((r) => session.once('done', r))
  await beto.mgr.help({ owner: ana.id, set, code, myName: 'Beto' })
  await carla.mgr.help({ owner: ana.id, set, code, myName: 'Carla' })
  const res = await done
  assert.equal(res.data.rooms[0].epoch, 1)
  assert.equal(res.data.rooms[0].key, ana.rooms[0].key)
  // una copia más VIEJA que la que ya guarda no la sustituye (reenvío tardío o malicioso)
  const viejo = Buffer.alloc(400, 5).toString('base64')
  const owner = ana.mgr.data.owner
  ana.rcvSend(beto.id, { k: 'upd', set, blob: viejo, at: owner.blobAt - 10 })
  await sleep(500)
  assert.notEqual(beto.mgr.data.custody[0].blob, viejo)
})

test('dejar la recuperación: los amigos borran su parte (y el que no estaba conectado, al volver); un amigo puede también olvidarla', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const set = ana.mgr.ownerView().set
  const idDani = dani.id
  dani.peers.get(ana.id).close()
  await ana.mgr.revoke()
  assert.equal(ana.mgr.ownerView(), null)
  await waitFor(() => beto.mgr.custodyView().items.length === 0 && carla.mgr.custodyView().items.length === 0, 15000, 'Beto y Carla borran la suya')
  assert.equal(dani.mgr.custodyView().items.length, 1, 'Dani no estaba conectado: aún la tiene')
  assert.equal(ana.mgr.data.pendingDel.length, 1, 'Ana recuerda que a Dani aún no se lo ha podido decir')
  await waitFor(() => ana.peers.has(idDani) && dani.peers.has(ana.id), 40000, 'Dani vuelve')
  await waitFor(() => dani.mgr.custodyView().items.length === 0, 20000, 'Dani la borra al volver')
  await waitFor(() => ana.mgr.data.pendingDel.length === 0, 20000, 'Dani confirma el borrado (dack) y Ana lo da por retirado') // la confirmación viaja después de borrar: en una máquina lenta llega tras la comprobación anterior
  assert.equal(ana.mgr.data.pendingDel.length, 0)
  assert.equal(JSON.stringify(ana.mgr.data).includes(set), false, 'Ana ya no guarda nada del reparto (ni la clave)')
  // un custodio puede olvidar lo que guarda (sin avisar: el dueño verá que ya no contesta cuando intente recuperar)
  await repartir(ana, [beto, carla, dani])
  const set2 = ana.mgr.ownerView().set
  assert.equal(beto.mgr.forget(ana.id, set2), true)
  assert.equal(beto.mgr.forget(ana.id, set2), false)
  assert.equal(beto.mgr.custodyView().items.length, 0)
})

test('un reparto nuevo sustituye al anterior (el viejo se retira) y exige 2 a 7 amigos de la sala con t válido', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id] }), /entre 2 y 7/)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [] }), /entre 2 y 7/)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, ana.id] }), /no válidos/)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, 'zz'] }), /no válidos/)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, 'ab'.repeat(32)] }), /no es miembro/, 'alguien que no es de la sala no vale (conectado o no)')
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id], t: 4 }), /no más que el número de amigos/)
  await assert.rejects(() => ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id], t: 1 }), R.RecoveryError)
  assert.equal(ana.mgr.ownerView(), null, 'los intentos fallidos no dejan nada a medias')
  await repartir(ana, [beto, carla, dani])
  const viejo = ana.mgr.ownerView().set
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id] })
  const nuevo = ana.mgr.ownerView().set
  assert.notEqual(viejo, nuevo)
  await waitFor(() => beto.mgr.custodyView().items.every((x) => x.set !== viejo), 15000, 'Beto olvida el reparto viejo')
  await waitFor(() => beto.mgr.custodyView().pending.length === 1, 15000, 'y recibe la petición del nuevo')
})

test('con poca gente: dos amigos bastan (hacen falta los dos), y un amigo desconectado al preparar recibe la petición cuando se conecta', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  // solo dos amigos (un grupo pequeño): t = n = 2, sin margen pero posible
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id] })
  assert.deepEqual([ana.mgr.ownerView().t, ana.mgr.ownerView().n], [2, 2])
  for (const c of [beto, carla]) { await waitFor(() => c.mgr.custodyView().pending.length === 1, 15000, 'petición'); c.mgr.accept(ana.id, ana.mgr.ownerView().set) }
  await waitFor(() => ana.mgr.ownerView().ready, 15000, 'listo con dos')
  // Dani está desconectado en el momento de preparar: Ana lo elige igualmente
  ana.peers.get(dani.id).close()
  assert.equal(ana.peers.has(dani.id), false, 'Dani no está conectado con Ana en este momento')
  await ana.mgr.setup({ room: 'r1', custodians: [beto.id, carla.id, dani.id] })
  const v = ana.mgr.ownerView()
  assert.equal(v.custodians.find((c) => c.id === dani.id).st, 'wait', 'Dani queda «esperando»')
  assert.equal(v.ready, false)
  await waitFor(() => ana.peers.has(dani.id) && dani.peers.has(ana.id), 40000, 'Dani vuelve')
  await waitFor(() => dani.mgr.custodyView().pending.length === 1, 20000, 'Dani recibe la petición al conectarse')
  dani.mgr.accept(ana.id, v.set)
  for (const c of [beto, carla]) await waitFor(() => c.mgr.custodyView().pending.length === 1, 15000, c.identity.name + ' recibe la del reparto nuevo').then(() => c.mgr.accept(ana.id, v.set))
  await waitFor(() => ana.mgr.ownerView().ready, 20000, 'listo con los tres')
})

test('el estado sobrevive a reiniciar la aplicación (se guarda cifrado) y un archivo dañado no rompe nada', async () => {
  const [ana, beto, carla, dani] = await sala(4)
  await repartir(ana, [beto, carla, dani])
  const again = new Recovery({ dir: ana.identityDir, identityDir: ana.identityDir, vault: ana.vault, getRooms: () => ana.rooms, getNode: () => ana })
  assert.equal(again.ownerView().set, ana.mgr.ownerView().set)
  assert.equal(again.ownerView().ready, true)
  const b2 = new Recovery({ dir: beto.identityDir, identityDir: beto.identityDir, vault: beto.vault, getRooms: () => [], getNode: () => beto })
  assert.equal(b2.custodyView().items.length, 1)
  fs.writeFileSync(path.join(carla.identityDir, 'recovery.json'), 'esto no es un archivo válido')
  assert.equal(new Recovery({ dir: carla.identityDir, identityDir: carla.identityDir, vault: carla.vault, getRooms: () => [], getNode: () => carla }).custodyView().items.length, 0)
})
