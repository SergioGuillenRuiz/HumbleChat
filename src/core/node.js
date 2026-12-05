'use strict'
// ChatNode: toda la parte de red/estado, sin nada de Electron.
//
// Cómo se "hostea" sin configurar nada:
//   · Todas las instancias se anuncian y se buscan en la DHT pública de Hyperswarm bajo un tema
//     derivado de la llave del grupo. El primero que abre la app simplemente queda anunciado;
//     el siguiente lo encuentra, abre una conexión directa (con NAT hole-punching) y listo.
//   · Cada conexión se autentica con un HMAC de la llave de grupo sobre el hash del handshake
//     Noise: quien no tenga la llave no entra aunque encuentre el tema.
//   · El historial no vive en una máquina: cada nodo guarda el suyo y, al conectar, intercambian
//     lo que les falta. Si el primero se va, nadie lo nota; si vuelve, se pone al día.
const { EventEmitter } = require('events')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const { LIMITS, PROTOCOL } = require('./constants')
const { encodeJSON, encodeBlob, encodeDatagram, Decoder } = require('./frames')
const { loadIdentity } = require('./identity')
const { Store, cleanEvent, cleanChannelName, CHAN_ID } = require('./store')
const dmcrypto = require('./dmcrypto')
const { Blobs } = require('./blobs')
const { Vault } = require('./vault')
const { Transfers, fmtBytes } = require('./xfer')
const { Ports } = require('./portshare')
const { RotHub, LIM: ROT_LIM } = require('./hostrot') // alojamiento rotativo de servidores de juego (el mundo viaja entre miembros)
const { Latency } = require('./lat')
const { topicOf, proofOf } = require('./groupkey')
const { sign } = require('./sign')
const { Relay } = require('./relay')
const { Bucket } = require('./portproto')
const G = require('./gov')
const { MAX_CLIP_BYTES: RC_CLIP_BYTES } = require('./rcproto')
const { LIMITS: REC_LIMITS } = require('./recovery')

const HEX64 = /^[0-9a-f]{64}$/
const MAILBOX = new Map() // identidad -> (etiqueta de sala -> petición): una identidad tiene UN buzón en la DHT; si pide entrar en dos salas a la vez, van las dos

const GOV_ERRORS = {
  off: 'Las votaciones de esta sala aún no están activadas.',
  'no-voter': 'Solo pueden proponer los miembros de la sala (a ti aún no te han admitido).',
  self: 'No puedes proponer una sanción contra ti.',
  expelled: 'Esa persona ya no está en la sala.',
  nothing: 'No hay nada que levantar.',
  same: 'La sala ya tiene esa regla.',
  quorum: 'Hacen falta al menos dos miembros más (sin contar a esa persona) para poder votar.',
  duplicate: 'Ya hay una votación igual abierta: vota en ella.',
  limit: 'Ya tienes tres votaciones abiertas.',
  bad: 'Propuesta no válida.'
}

// Un canal de voz puede ser nuevo para nosotros (su evento aún no ha llegado): basta con que el id sea válido.
function cleanVoice(v) {
  if (!v || typeof v !== 'object' || typeof v.ch !== 'string' || !CHAN_ID.test(v.ch)) return null
  return { ch: v.ch, mute: !!v.mute, deaf: !!v.deaf, share: !!v.share, cam: !!v.cam }
}

function cleanVector(v) {
  if (!v || typeof v !== 'object') return {}
  const out = {}
  for (const [a, n] of Object.entries(v)) if (HEX64.test(a) && Number.isInteger(n) && n > 0) out[a] = n
  return out
}

/** Imágenes de tamaño razonable y avatares: se descargan solas. Lo demás, cuando alguien lo pide. */
const isAuto = (a) => /^image\//.test(a.mime || 'image/') && a.size <= LIMITS.autoBlob

// Topes por conexión y por autor (una persona con la llave puede inventar autores y pedir el historial entero una y otra vez)
const SYNC = { reqRate: 2, reqBurst: 20, bytesRate: 2 * 1024 * 1024, bytesBurst: 8 * 1024 * 1024, retryMs: 1500 } // peticiones por s; bytes de historial por s
const SIGNAL = { bytesRate: 256 * 1024, bytesBurst: 1024 * 1024 } // señales de llamada entregadas a la interfaz, por conexión
const STRANGER = { perAuthor: 20, authors: 1000, perConn: 300, openAuthors: 1000 } // eventos de quien aún no es miembro; autores distintos en una sala sin votaciones

class Peer {
  constructor(node, conn) {
    this.node = node
    this.conn = conn
    this.id = conn.remotePublicKey.toString('hex')
    this.ready = false
    this.closed = false
    this.name = null
    this.voice = null
    this.misses = new Map() // hash -> momento del último "no lo tengo"
    this.gapAsked = new Map() // autor -> n pedido
    const t0 = Date.now()
    const L = node.syncLimits || SYNC
    this.syncReq = new Bucket(L.reqRate, L.reqBurst, t0) // peticiones de historial que atiendo a esta conexión
    this.syncBytes = new Bucket(L.bytesRate, L.bytesBurst, t0) // historial que le mando
    this.sigBytes = new Bucket(SIGNAL.bytesRate, SIGNAL.bytesBurst, t0) // señales de llamada que acepto de ella
    this.strangerEv = 0 // eventos de autores desconocidos que ha introducido esta conexión
    this.decoder = new Decoder(
      (msg) => node._onMessage(this, msg),
      (h, off, total, data) => node._onBlobFrame(this, h, off, total, data),
      () => this.close(),
      (data) => node.emit('datagram', this.id, data),
      (id, off, data) => node.rot?.onData(this, id, off, data) || node.xfer?.onData(this, id, off, data),
      (fromClient, c, data) => node.ports?.onData(this, fromClient, c, data)
    )
    conn.on('data', (d) => this.decoder.push(d))
    conn.on('error', () => {})
    conn.on('close', () => { this.closed = true; node._onPeerClose(this) })
    conn.setTimeout?.(12000) // keepalive cada 5 s: un proceso muerto se nota en ~12 s
  }

  send(obj) {
    if (this.closed || this.ending || this.conn.destroyed) return
    this.conn.write(encodeJSON(obj))
  }

  /** Cierre ordenado: lo que ya se escribió llega (así el expulsado se entera de por qué), no se envía nada más y a los 2 s se corta. */
  finish() {
    if (this.closed || this.ending) return
    this.ending = true
    this.ready = false
    try { this.conn.end() } catch {}
    const t = setTimeout(() => this.close(), 2000)
    t.unref?.()
  }

  /** Datagrama del túnel: como UDP, si el enlace va saturado se descarta en vez de acumularse. */
  sendDatagram(data) {
    if (this.closed || this.conn.destroyed || data.length > 16 * 1024) return false
    if ((this.conn.writableLength || 0) > 512 * 1024) return false
    this.conn.write(encodeDatagram(data))
    return true
  }

  write(buf) {
    if (this.closed || this.conn.destroyed) return Promise.resolve()
    if (this.conn.write(buf)) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => { this.conn.off('drain', done); this.conn.off('close', done); resolve() }
      this.conn.once('drain', done)
      this.conn.once('close', done)
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.conn.destroy()
    this.node._onPeerClose(this)
  }
}

class ChatNode extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir        carpeta de datos de la sala (historial, adjuntos)
   * @param {string} [o.identityDir] carpeta de la identidad (por defecto, la misma; con varias salas se comparte)
   * @param {string} o.groupKey   llave del grupo
   * @param {string[]} [o.bootstrap] nodos de arranque propios ("host:puerto"); por defecto los públicos
   * @param {object} [o.dht]      DHT ya creada (tests con red local)
   * @param {object} [o.dhtOpts]  opciones extra para la DHT (solo tests: host 127.0.0.1)
   * @param {object} [o.relay]    tiempos del relé de presencia y señales (solo tests)
   */
  constructor({ dir, groupKey, bootstrap = undefined, dht = undefined, dhtOpts = {}, relay = {}, appVersion = '', rediscover = {}, identityDir = null, oldKeys = [], epoch = 0, founder = false, joining = false, gov = {}, vault = null, syncLimits = {} }) {
    super()
    this.vault = vault || new Vault(null) // cifrado en reposo (vault.js); sin clave, todo en claro (pruebas)
    this.identityDir = identityDir || dir // la identidad es una sola para todas las salas; el historial, de cada una
    this.rediscoverCfg = { firstMs: 15000, maxMs: 120000, connectedMs: 180000, tickMs: 2000, ...rediscover }
    this.appVersion = String(appVersion || '').slice(0, 20)
    this.dir = dir
    this.groupKey = groupKey
    // Gobierno de la sala (gov.js): la llave cambia por épocas cuando se echa a alguien o se renueva. Las anteriores se siguen
    // escuchando un tiempo, solo para entregar la nueva a quien estuviera ausente.
    this.oldKeys = oldKeys.filter((k) => k && /^[0-9a-f]{64}$/.test(k.key) && k.until > Date.now()).slice(0, 4)
    this.epoch = epoch
    this.founder = founder // sala recién creada por esta persona: ella la constituye
    // `joining`: quien llega con el código de una sala ajena. No se anuncia, no acepta llamadas y solo habla con quien ya sea miembro: así
    // no ve la dirección (IP) de nadie hasta que lo admiten. Su petición de entrada viaja por la DHT (buzón), sin conexión con nadie.
    this.joining = !!joining
    this.knocks = new Map() // quién llamó a la puerta y cuándo (para no leer su petición en cada intento)
    this.knockLog = []
    // Topes de historial: las pruebas solo pueden ACORTARLOS (nunca ampliarlos)
    this.syncLimits = { ...SYNC }
    for (const k of Object.keys(SYNC)) if (Number.isFinite(syncLimits[k]) && syncLimits[k] > 0 && syncLimits[k] <= SYNC[k]) this.syncLimits[k] = syncLimits[k]
    this.govOpts = { cfg: {}, constituteMs: 8000, tickMs: 5000, offlineMs: 60000, ...gov } // offlineMs: cuánto sin conexión para votar por él su representante
    this.startedAt = Date.now()
    this.blobPolicy = () => true // ¿hay espacio para bajar adjuntos solos? (la aplicación lo ajusta según el presupuesto)
    this.xfer = new Transfers(this) // envíos directos de archivos grandes (xfer.js): no pasan por la sala ni ocupan espacio
    this.lat = new Latency(this) // latencias con cada miembro, para recomendar quién aloja una partida (lat.js)
    this.ports = new Ports(this) // puertos compartidos con miembros de la sala (portshare.js): túnel TCP/UDP por la conexión directa
    let rotLimits; try { if (process.env.HUMBLECHAT_ROT_LIMITS) rotLimits = JSON.parse(process.env.HUMBLECHAT_ROT_LIMITS) } catch {} // solo pruebas: plazos más CORTOS (RotHub nunca los alarga)
    this.rot = new RotHub(this, { limits: rotLimits }) // alojamiento rotativo (hostrot.js): quién tiene el turno de alojar y la copia del mundo, solo por la conexión directa
    this.lastSeen = new Map() // id -> cuándo se le vio conectado por última vez (para saber quién está ausente)
    this.joinAt = 0
    this.strangers = new Set() // autores con eventos guardados que no son miembros (con votaciones)
    this._quotaDrops = false // se descartó algo por los topes: al admitir a alguien se vuelve a pedir el historial
    this.gov = null
    this.govMeta = {}
    this.banned = new Set() // expulsados por votación: no se les deja entrar
    this.limited = new Set() // ausentes con una llave antigua: solo reciben el gobierno, para poder ponerse al día
    this.graceDiscs = new Map()
    this.expelledMe = false
    this.bootstrap = bootstrap
    this.injectedDht = dht
    this.dhtOpts = dhtOpts
    this.peers = new Map() // id -> Peer (autenticados)
    this.all = new Set()
    this.voice = null
    this.wanted = new Map() // hash -> { size, peerId }
    this.waiters = new Map() // hash -> Set<Peer> esperando a que lo tengamos
    this.state = 'connecting'
    this.membersDirty = false
    this.stopped = false
    this.relay = new Relay(this, relay)
  }

  /** Estado interno de la red P2P, solo para diagnosticar fallos en pruebas (se expone con HUMBLECHAT_NET_DEBUG). */
  debugInfo() {
    const safe = (fn) => { try { return fn() } catch { return null } }
    const dht = this.swarm?.dht
    return {
      dht: dht ? { host: dht.host, port: dht.port, firewalled: dht.firewalled, randomized: dht.randomized, nodes: safe(() => dht.nodes.length), bootstrapped: dht.bootstrapped } : null,
      swarm: {
        connections: safe(() => this.swarm.connections.size),
        connecting: this.swarm?.connecting,
        peers: safe(() => [...this.swarm.peers.values()].map((p) => ({ k: p.publicKey.toString('hex').slice(0, 8), attempts: p.attempts, banned: p.banned, proven: p.proven, priority: p.priority, waiting: p.waiting, explicit: p.explicit })))
      },
      friends: [...this.peers.keys()].map((k) => k.slice(0, 8)),
      indirect: [...this.relay.reachable().keys()].map((k) => k.slice(0, 8))
    }
  }

  get id() { return this.identity.id }
  get name() { return this.store.names.get(this.id)?.name || this.identity.name }

  async start() {
    this.identity = loadIdentity(this.identityDir, this.vault)
    this._dmCache = new Map() // id del directo -> a quién va (solo los que son de la persona)
    this._dmLoose = new Set() // directos míos cuyo destinatario aún no se sabe (se averigua cuando se conoce a más gente)
    this._dmLooseAt = -1
    this._dmHint = null // destinatario del directo que se está escribiendo ahora mismo
    this.store = new Store(path.join(this.dir, 'log'), this.vault)
    this.store.dmTo = (ev) => this._dmTo(ev)
    this.store.open()
    this._relinkDms()
    this.blobs = new Blobs(path.join(this.dir, 'blobs'), this.vault)
    this.blobs.migrate().catch(() => {}) // adjuntos de antes del cifrado: se cifran en segundo plano
    this.lastTs = 0
    this._loadGovMeta()
    this._refreshGov()

    this._syncProfile()

    // Nodos de la DHT conocidos de la última vez: permiten arrancar aunque los nodos de arranque públicos no respondan.
    this.nodesFile = path.join(this.dir, 'dht-nodes.json')
    const dht = this.injectedDht || new DHT({
      ...(this.bootstrap ? { bootstrap: this.bootstrap } : {}),
      nodes: this._loadNodes(),
      ...this.dhtOpts
    })
    this.swarm = new Hyperswarm({ keyPair: this.identity.keyPair, dht, firewall: (key, payload) => this._firewall(key, payload) })
    this.swarm.on('connection', (conn) => this._onConnection(conn))
    this.swarm.on('error', () => {})
    this.swarm.dht.on('network-update', () => this._refreshState())

    if (this.joining) { // la petición de entrada se deja en el buzón de la DHT ANTES de buscar a los miembros
      await Promise.race([this._publishJoin().catch(() => {}), new Promise((r) => setTimeout(r, 8000))])
      this.joinTimer = setInterval(() => this._publishJoin().catch(() => {}), 5 * 60 * 1000)
      this.joinTimer.unref?.()
    }
    this.discovery = this.swarm.join(topicOf(this.groupKey), { server: !this.joining, client: true })
    for (const k of this.oldKeys) this._joinGrace(k)
    this.relay.start()
    this.lat.start()
    this._startGov()
    this._startRediscovery()
    this.connectTimer = setTimeout(() => { if (!this.ready) this._setState('offline') }, 15000)
    this.pumpTimer = setInterval(() => this._pumpBlobs(), 20000)
    this.pumpTimer.unref?.()
    this.nodesTimer = setInterval(() => this._saveNodes(), 5 * 60 * 1000)
    this.nodesTimer.unref?.()
    this.swarm.flush().then(() => {
      this.ready = true
      this._refreshState()
      this._saveNodes()
    }, () => {})
    this._setState('connecting')
  }

  /**
   * Hyperswarm solo repite la búsqueda de amigos cada 10 minutos. Si la primera falla (paquetes perdidos, NAT simétrico con
   * puertos aleatorios), alguien se quedaría sin ver a nadie ese rato. Mientras no haya ningún amigo conectado se repite con
   * retroceso (15 s, 30 s, 1 min… hasta 2 min); con amigos, solo de vez en cuando para encontrar a los que falten.
   */
  _startRediscovery() {
    const c = this.rediscoverCfg
    let last = Date.now()
    let wait = c.firstMs
    this.rediscoverTimer = setInterval(() => {
      if (this.stopped) return
      const lonely = this.peers.size === 0
      if (!lonely || this.joining) wait = c.firstMs // al volver a quedarse solo, se empieza otra vez deprisa; quien espera entrar llama a la puerta a menudo (así conecta enseguida al admitirlo)
      const due = lonely ? wait : c.connectedMs
      if (Date.now() - last < due) return
      last = Date.now()
      if (lonely && !this.joining) wait = Math.min(wait * 2, c.maxMs)
      this.discovery?.refresh().catch(() => {})
    }, c.tickMs)
    this.rediscoverTimer.unref?.()
  }

  async stop() {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.connectTimer)
    clearInterval(this.pumpTimer)
    clearInterval(this.nodesTimer)
    clearInterval(this.rediscoverTimer)
    clearInterval(this.govTimer)
    clearInterval(this.joinTimer)
    clearTimeout(this.constituteTimer)
    this.relay.stop()
    this.xfer.stop()
    this.ports.stop()
    this.rot.stop()
    this.lat.stop()
    this._saveNodes()
    for (const p of [...this.all]) { p.send({ t: 'bye' }); }
    await new Promise((r) => setTimeout(r, 50))
    try { await this.swarm.destroy() } catch {}
    for (const h of [...this.blobs.receiving.keys()]) this.blobs.abort(h)
    await this.store.close()
  }

  _loadNodes() {
    try {
      const nodes = JSON.parse(fs.readFileSync(this.nodesFile, 'utf8'))
      return nodes.filter((n) => n && typeof n.host === 'string' && Number.isInteger(n.port)).slice(0, 100)
    } catch { return [] }
  }

  _saveNodes() {
    try {
      const nodes = this.swarm.dht.toArray({ limit: 64 })
      if (!nodes.length) return
      fs.writeFileSync(this.nodesFile + '.tmp', JSON.stringify(nodes))
      fs.renameSync(this.nodesFile + '.tmp', this.nodesFile)
    } catch {}
  }

  suspend() { try { this.swarm.suspend() } catch {} }
  resume() { try { this.swarm.resume() } catch {} }

  // ───────────────────────── estado hacia la UI ─────────────────────────

  _refreshState() {
    if (this.stopped) return
    if (!this.ready) return
    this._setState(this.swarm.dht.online === false ? 'offline' : 'online')
  }

  _setState(state) {
    this.state = state
    this.emit('status', this.status())
  }

  status() {
    const outdated = !!this.mismatch && Date.now() - this.mismatch.at < 60000
    return { state: this.state, peers: this.peers.size, ...(outdated ? { mismatch: true } : {}) }
  }

  _members() {
    if (this._pending()) return [] // quien aún no es miembro no ve a nadie de la sala
    const ids = new Set(this.store.members().keys())
    const waiting = new Set([...this.limited].filter((p) => p.limited === 'pending').map((p) => p.id)) // conectados esperando que los admitan
    for (const id of waiting) ids.add(id)
    for (const id of this.peers.keys()) ids.add(id)
    for (const id of this.relay.reachable().keys()) ids.add(id)
    ids.add(this.id)
    const out = []
    for (const id of ids) {
      const peer = this.peers.get(id)
      const via = peer ? null : this.relay.reachable().get(id) // alcanzable solo a través de otro amigo (p. ej. dos NAT simétricos)
      const me = id === this.id
      const g = this.gov?.governed ? this._govOf(id) : null
      out.push({
        id,
        name: (me ? this.name : this.store.names.get(id)?.name || peer?.name || this.gov?.admissionOf?.(id)?.name) || 'Amigo ' + id.slice(0, 4),
        av: this.store.names.get(id)?.av || null,
        ...(g ? { gov: g } : {}),
        online: me || !!peer || !!via || waiting.has(id),
        ...(via ? { indirect: true } : {}),
        voice: me ? this.voice : peer ? peer.voice : via ? via.voice : null
      })
    }
    return out
  }

  members() { return this._members() }

  _emitMembers() {
    if (this.membersDirty) return
    this.membersDirty = true
    queueMicrotask(() => {
      this.membersDirty = false
      if (!this.stopped) this.emit('members', this._members())
    })
  }

  snapshot() {
    if (this._pending()) return { me: { id: this.id, name: this.name }, members: [], status: this.status(), channels: [], last: {}, dms: [] } // nada de la sala hasta que lo admitan
    const channels = this.store.channels()
    const last = {}
    for (const c of channels) if (c.type === 'text') {
      const ev = this.store.last(c.id)
      last[c.id] = ev ? { ts: ev.ts, a: ev.a } : null
    }
    for (const [peer, ev] of this.store.dmPeers(this.id)) last['dm:' + peer] = { ts: ev.ts, a: ev.a }
    return { me: { id: this.id, name: this.name }, members: this._members(), status: this.status(), channels, last, dms: [...this.store.dmPeers(this.id).keys()] }
  }

  // Quien aún no es miembro no lee nada de la sala, ni siquiera lo que ya tuviera en su equipo de antes
  history(ch, opts) { return this._pending() ? [] : this.store.history(ch, opts) }
  around(ch, id) { return this._pending() ? null : this.store.around(ch, id) }
  pinned(ch) { return this._pending() ? [] : this.store.pinned(ch) }

  /** Estado de la red para la pestaña Diagnóstico (sin IPs). */
  diagnostics() {
    const link = (p) => {
      const addr = p.conn.rawStream?.remoteHost || ''
      return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.|f[cd])/i.test(addr) ? 'red local' : 'directa'
    }
    return {
      status: this.status(),
      peers: [...this.peers.values()].map((p) => ({ name: this.store.names.get(p.id)?.name || p.name || p.id.slice(0, 6), link: link(p), app: p.app || null }))
    }
  }

  // ───────────────────────── acciones locales ─────────────────────────

  _author(fields) {
    // Quien aún no es miembro no escribe nada en la sala (solo su petición de entrada y su perfil, que no sale de su equipo)
    if (fields.t !== 'gov' && fields.t !== 'prof' && this._pending()) throw new Error('Aún no te han admitido en la sala: los miembros están votando tu entrada.')
    const ts = Math.max(Date.now(), this.lastTs + 1)
    this.lastTs = ts
    const ev = { a: this.id, n: this.store.nextN(this.id), ts, ...fields }
    ev.sig = sign(this.identity.keyPair.secretKey, this._canonical(ev))
    if (this.store.add(ev) !== 'new') throw new Error('Evento inválido')
    const stored = this.store.events.get(`${ev.a}:${ev.n}`)
    this.emit('event', stored)
    if (stored.t === 'prof') this._emitMembers()
    this._broadcast({ t: 'ev', e: stored })
    if (stored.t === 'gov') { this._toLimited({ t: 'ev', e: stored }); this._refreshGov() }
    return stored
  }

  // La firma se calcula sobre la versión normalizada del evento (la misma que verificarán los demás).
  _canonical(ev) {
    const clean = cleanEvent({ ...ev, sig: '0'.repeat(128) })
    if (!clean) throw new Error('Evento inválido')
    return clean
  }

  /** ¿Permite la sala esto? (reglas votadas, gov.js `POLICIES`). Sin votaciones, todo está permitido. */
  policy(key) { return !this.gov?.governed || this.gov.policy[key] !== false }

  send(ch, text, att, re) {
    if (att?.length && !this.policy('adjuntos')) throw new Error('Esta sala ha votado no permitir adjuntos.')
    return this._author({ t: 'msg', ch, text: String(text ?? ''), ...(att && att.length ? { att } : {}), ...(re ? { re } : {}) })
  }

  /** Editar un mensaje propio. */
  edit(id, text) {
    const target = this.store.events.get(id)
    if (!target || target.t !== 'msg' || target.a !== this.id || this.store.deleted.has(id)) return null
    return this._author({ t: 'edit', x: id, text: String(text ?? '') })
  }

  /** Poner o quitar una reacción en cualquier mensaje. */
  react(id, emoji, on) {
    if (!this.store.message(id)) return null
    return this._author({ t: 'react', x: id, e: String(emoji), on: !!on })
  }

  /** "Está escribiendo…": efímero, solo a los conectados directamente. */
  typing(ch) {
    if (typeof ch === 'string' && CHAN_ID.test(ch) && !this._pending()) this._broadcast({ t: 'typ', ch })
  }

  // ── canales ──
  createChannel(kind, name) {
    const n = cleanChannelName(kind, name)
    if (!n) throw new Error('Ese nombre de canal no es válido.')
    if (this.store.channels().length >= LIMITS.channels) throw new Error('Ya hay demasiados canales.')
    const id = 'c' + crypto.randomBytes(5).toString('hex')
    this._author({ t: 'chan', ch: id, k: kind, name: n, del: false })
    return id
  }

  renameChannel(id, name) {
    const c = this.store.channel(id)
    const n = c && cleanChannelName(c.type, name)
    if (!c || !n) throw new Error('Ese nombre de canal no es válido.')
    if (n !== c.name) this._author({ t: 'chan', ch: id, k: c.type, name: n, del: false })
  }

  deleteChannel(id) {
    const c = this.store.channel(id)
    if (!c) return
    if (c.type === 'text' && this.store.channels().filter((x) => x.type === 'text').length < 2) throw new Error('Tiene que quedar al menos un canal de texto.')
    this._author({ t: 'chan', ch: id, k: c.type, name: c.name, del: true })
  }

  // ── fijados, avatar y vistas previas ──
  pin(id, on) {
    if (!this.store.message(id)) return null
    return this._author({ t: 'pin', x: id, on: !!on })
  }

  /** Vista previa de un enlace de un mensaje propio (la obtiene quien lo envía, nunca el que lo recibe). */
  embed(id, { url, title, desc, site }) {
    const t = this.store.events.get(id)
    if (!t || t.t !== 'msg' || t.a !== this.id || this.store.deleted.has(id)) return null
    return this._author({ t: 'emb', x: id, url, title: title || '', desc: desc || '', site: site || '' })
  }

  /** `bytes` ya viene reducido (cuadrado, WebP); null quita el avatar. */
  setAvatar(bytes) {
    const file = path.join(this.identityDir, 'avatar.bin') // el avatar es de la persona, no de una sala: viaja a todas
    if (!bytes) {
      try { fs.rmSync(file, { force: true }) } catch {}
      this._author({ t: 'prof', name: this.name })
      return null
    }
    if (bytes.length > LIMITS.avatar) throw new Error('El avatar pesa demasiado.')
    const { h, size } = this.blobs.put(Buffer.from(bytes))
    try { this.vault.writeFile(file, Buffer.from(bytes), 'avatar') } catch {}
    this._author({ t: 'prof', name: this.name, av: h, avs: size })
    return h
  }

  /** Al arrancar una sala: tu nombre y tu avatar actuales deben estar en su historial (una sala nueva empieza vacía). */
  _syncProfile() {
    const mine = this.store.names.get(this.id)
    const file = path.join(this.identityDir, 'avatar.bin')
    let bytes = null
    try { bytes = this.vault.openFile(fs.readFileSync(file), 'avatar') } catch {}
    if (!bytes && mine?.av) { // avatar de antes de tener varias salas: solo estaba como adjunto de esta sala
      try { bytes = this.blobs.read(mine.av); this.vault.writeFile(file, bytes, 'avatar') } catch { bytes = null }
    }
    if (bytes && bytes.length > 0 && bytes.length <= LIMITS.avatar) {
      const { h, size } = this.blobs.put(bytes)
      if (mine?.av !== h || mine?.name !== this.identity.name) this._author({ t: 'prof', name: this.identity.name, av: h, avs: size })
    } else if (mine?.name !== this.identity.name) this._author({ t: 'prof', name: this.identity.name, ...this._avatarFields() })
  }

  // ── mensajes directos ──
  dm(to, text) {
    text = String(text ?? '')
    if (!HEX64.test(to) || to === this.id) throw new Error('Destinatario no válido.')
    if (!text.trim() || text.length > LIMITS.text) throw new Error('Mensaje no válido.')
    // La sala replica el evento: ni el destinatario (solo una etiqueta que reconocen los dos extremos) ni la longitud (se rellena por tramos) se ven
    const sk = this.identity.keyPair.secretKey
    const box = dmcrypto.seal(sk, to, text, { pad: true })
    if (box.length > 12000) throw new Error('El mensaje es demasiado largo.')
    this._dmHint = to
    try { return this._author({ t: 'dm', tag: dmcrypto.tag(sk, to, box), box }) } finally { this._dmHint = null }
  }

  /** A quién va un directo con etiqueta: a mí (si la etiqueta cuadra con su autor) o, si es mío, a quien cuadre entre la gente que conozco. null si no es de la persona. */
  _dmTo(ev) {
    if (!ev.tag) return null
    const id = `${ev.a}:${ev.n}`
    const known = this._dmCache.get(id)
    if (known) return known
    const sk = this.identity.keyPair.secretKey
    let to = null
    if (ev.a !== this.id) {
      if (dmcrypto.tag(sk, ev.a, ev.box) === ev.tag) to = this.id
    } else {
      for (const c of this._dmCandidates()) if (c !== this.id && dmcrypto.tag(sk, c, ev.box) === ev.tag) { to = c; break }
      if (!to) { this._dmLoose.add(id); return null }
      this._dmLoose.delete(id)
    }
    if (to) this._dmCache.set(id, to)
    return to
  }

  *_dmCandidates() {
    const seen = new Set()
    if (this._dmHint) { seen.add(this._dmHint); yield this._dmHint }
    for (const src of [this.gov?.members?.keys() || [], this.store.names.keys(), this.store.counts.keys()]) {
      for (const c of src) if (!seen.has(c)) { seen.add(c); yield c }
    }
  }

  /** Vuelve a intentar ubicar los directos míos cuyo destinatario no se sabía (llegaron antes de conocer a quien los recibió). */
  _relinkDms() {
    if (!this._dmLoose.size) return
    for (const id of [...this._dmLoose]) {
      const ev = this.store.events.get(id)
      if (!ev) { this._dmLoose.delete(id); continue }
      if (this._dmTo(ev)) this.store.placeDm(ev)
    }
  }

  /** Un mensaje directo descifrado con la forma de un mensaje de canal (ch = "dm:<otro>"), o null si no es para nosotros. */
  openDm(ev) {
    if (ev.t !== 'dm') return null
    const to = this.store.toOf(ev)
    if (!to || (ev.a !== this.id && to !== this.id)) return null
    const peer = ev.a === this.id ? to : ev.a
    const text = dmcrypto.open(this.identity.keyPair.secretKey, peer, ev.box)
    return text === null ? null : { t: 'msg', ch: 'dm:' + peer, a: ev.a, n: ev.n, ts: ev.ts, text, dm: true }
  }

  dmHistory(peer, { beforeTs = null, beforeId = null, limit = 60 } = {}) {
    if (!HEX64.test(peer) || this._pending()) return []
    let list = this.store.dmThread(this.id, peer)
    if (beforeTs !== null) list = list.filter((e) => e.ts < beforeTs || (e.ts === beforeTs && `${e.a}:${e.n}` < String(beforeId)))
    return list.slice(-limit).map((e) => this.openDm(e)).filter(Boolean)
  }

  search(query, opts) { return this._pending() ? [] : this.store.search(query, opts) }

  remove(id) {
    if (typeof id !== 'string' || !id.startsWith(this.id + ':')) return null
    return this._author({ t: 'del', x: id })
  }

  setName(name) {
    const n = this.identity.setName(name)
    this._author({ t: 'prof', name: n, ...this._avatarFields() })
    return n
  }

  // Nombre y avatar viajan en el mismo evento: cambiar uno conserva el otro.
  _avatarFields() {
    const cur = this.store.names.get(this.id)
    return cur?.av ? { av: cur.av, avs: cur.avs } : {}
  }

  setVoice(v) {
    this.voice = this._pending() ? null : cleanVoice(v) // quien aún no es miembro no entra en llamadas
    this._broadcast({ t: 'pres', voice: this.voice })
    this.relay.announce()
    this._emitMembers()
  }

  signal(to, data) {
    if (this._pending()) return false
    const p = this.peers.get(to)
    if (p) p.send({ t: 'sig', data })
    return p ? true : this.relay.sendSignal(to, data) // sin conexión directa: por el amigo que nos une
  }

  /**
   * Mensaje del control remoto de pantalla. SOLO por una conexión directa con un miembro (nunca por el relé de un tercero: quien
   * recibe se fía de la clave de la conexión, y por un intermediario no habría tal garantía).
   */
  rcSend(to, d) {
    if (this._pending()) return false
    if (d?.k === 'req' && !this.policy('control')) return false // la sala votó no permitir el control remoto
    const p = this.peers.get(to)
    if (!p || p.closed || !p.ready || p.limited) return false
    p.send({ t: 'rc', d })
    return true
  }

  /**
   * Mensaje de la recuperación de cuenta con amigos (recovery.js). Como `rcSend`: SOLO por una conexión directa con un miembro, nunca por el
   * relé de un tercero (quien recibe se fía de la clave de la conexión para saber de quién es la parte que le piden guardar).
   */
  rcvSend(to, d) {
    if (this._pending()) return false
    const p = this.peers.get(to)
    if (!p || p.closed || !p.ready || p.limited) return false
    p.send({ t: 'rcv', d })
    return true
  }

  /** Envía un datagrama del túnel UDP a un amigo con conexión directa. */
  sendDatagram(to, data) {
    return !!this.peers.get(to)?.sendDatagram(data)
  }

  /**
   * Envío directo de un archivo grande: se OFRECE a quienes elijas (conectados ahora) y quien acepta lo recibe directamente, sin pasar
   * por la sala. En el historial solo queda un aviso corto (en el canal `ch` o en el directo con `dm`).
   */
  sendDirect({ to, file, ch = null, dm = null }) {
    if (this._pending()) throw new Error('Aún no te han admitido en la sala: los miembros están votando tu entrada.')
    if (!this.policy('envio')) throw new Error('Esta sala ha votado no permitir el envío directo de archivos.')
    const r = this.xfer.offer(to, file)
    const names = r.to.map((id) => this.store.names.get(id)?.name || this.peers.get(id)?.name || 'Amigo ' + id.slice(0, 4))
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}` : names[0]
    const text = `${this.name} envía «${r.name}» (${fmtBytes(r.size)}) por envío directo a ${list}.`
    if (dm) this.dm(dm, text)
    else this.send(ch, text)
    return r
  }

  addBlob(buf, meta) {
    const { h, size } = this.blobs.put(buf)
    const name = String(meta.name || 'archivo').replace(/\p{Cc}/gu, '').slice(0, 120) || 'archivo'
    return { h, size, name, mime: meta.mime, w: meta.w, ht: meta.ht, ...(typeof meta.th === 'string' && meta.th.length <= LIMITS.thumb ? { th: meta.th } : {}) }
  }

  /** Espera a tener un adjunto (si falta, lo pide a los demás reintentando). Se lee después con `blobs.read(h)` (descifrado). */
  whenBlob(h, timeout = 20000) {
    if (this.blobs.has(h)) return Promise.resolve(h)
    return new Promise((resolve, reject) => {
      const done = (fn, v) => { clearTimeout(t); clearInterval(retry); this.off('blob', onBlob); fn(v) }
      const t = setTimeout(() => done(reject, new Error('timeout')), timeout)
      const retry = setInterval(() => this._pumpBlobs(h), 3000)
      const onBlob = (got) => { if (got === h) done(resolve, h) }
      this.on('blob', onBlob)
      this._pumpBlobs(h)
    })
  }

  /** Avance de la descarga de un adjunto (para la barra de progreso). */
  blobProgress(h) {
    if (this.blobs.has(h)) return { done: true }
    const r = this.blobs.receiving.get(h)
    return { done: false, got: r?.got || 0, total: r?.total || this.wanted.get(h)?.size || 0 }
  }

  _broadcast(msg, except = null) {
    const frame = encodeJSON(msg)
    for (const p of this.peers.values()) if (p !== except && !p.closed) p.conn.write(frame)
  }

  // ───────────────────────── conexiones ─────────────────────────

  _onConnection(conn) {
    if (this.stopped) return conn.destroy()
    const peer = new Peer(this, conn)
    this.all.add(peer)
    peer.send({
      t: 'hello',
      v: PROTOCOL,
      proof: proofOf(this.groupKey, conn.handshakeHash),
      ...(this._liveOldKeys().length ? { proofs: this._liveOldKeys().map((k) => proofOf(k.key, conn.handshakeHash)) } : {}),
      // A quien aún no es miembro no se le cuenta nada de la sala, ni siquiera cómo me llamo o si estoy en una llamada
      ...(this._notMember(peer.id) ? {} : {
        name: this.name,
        app: this.appVersion, // versión de la aplicación (solo informativa: sirve para diagnosticar amigos con versión antigua)
        voice: this.voice
      })
    })
  }

  /** ¿La sala tiene votaciones y esa persona aún no es miembro? (tiene la llave, pero no se le ha admitido) */
  _notMember(id) {
    const S = this.gov
    return !!S?.governed && !S.members.has(id) && id !== this.id
  }

  /** ¿Soy yo quien aún no es miembro? */
  _pending() {
    const S = this.gov
    if (S?.governed) return !S.members.has(this.id) && !S.expelled.has(this.id)
    return this.joining // aún no sé si la sala tiene votaciones: quien llega con el código no ve nada hasta saber que lo han admitido
  }

  // ───────────────────────── direcciones (IP): solo los miembros las ven ─────────────────────────
  // Una conexión directa enseña la dirección de cada lado. Hyperswarm pregunta a `firewall` antes de CONTESTAR a quien llama (y antes de
  // que se le diga nada de dónde estamos) y antes de LLAMAR a alguien. Con votaciones, solo se habla con miembros: quien tiene el código
  // pero no ha sido admitido no obtiene ninguna dirección, ni siquiera la de quien le abre la puerta.

  /** @returns {boolean} true = no hablar con esa clave */
  _firewall(key, payload) {
    const hex = Buffer.from(key).toString('hex')
    const incoming = payload !== null && payload !== undefined // sin carga = soy yo quien llama
    const S = this.gov
    if (S?.governed) {
      if (S.expelled.has(hex)) return true
      if (this._pending()) return incoming // no soy miembro: nadie me llama; yo puedo llamar (solo me contestan los miembros)
      if (S.members.has(hex)) return false
      if (incoming) this._knock(hex) // alguien que no es miembro llama a la puerta: puede traer su petición de entrada en el buzón
      return true
    }
    // Sin votaciones: sala de las de antes (entra quien tenga la llave) o quien llega y aún no sabe nada
    return this.joining ? incoming : false
  }

  /** La llave de la sala identificada en el buzón (sin enseñarla): una petición vale solo para la sala a la que se dirige. */
  _roomTag() { return crypto.createHash('sha256').update('hc-entrada-v1\n' + this.groupKey).digest('hex').slice(0, 16) }

  /** Mi petición de entrada más reciente (la crea si no hay o ya va a caducar). */
  _myJoin() {
    let last = null
    for (const e of this.store.gov) if (e.a === this.id && e.k === 'join' && (!last || e.n > last.n)) last = e
    if (last && Date.now() - last.ts < 5 * 24 * 3600 * 1000) return last
    return this._author({ t: 'gov', k: 'join', name: this.name })
  }

  /** Deja la petición en la DHT, firmada con mi identidad: los miembros la leen cuando llamo a su puerta. Sin conexión con nadie. */
  async _publishJoin() {
    if (this.stopped || !this.swarm || !this.joining) return
    const ev = this._myJoin()
    const reg = MAILBOX.get(this.id) || MAILBOX.set(this.id, new Map()).get(this.id)
    reg.set(this._roomTag(), { r: this._roomTag(), e: ev, at: Date.now() })
    let list = [...reg.values()].sort((a, b) => b.at - a.at)
    let value
    for (; list.length; list.pop()) { // si no cabe (1000 bytes), se quedan las más nuevas
      value = Buffer.from(JSON.stringify(list.map(({ r, e }) => ({ r, e }))))
      if (value.length <= 1000) break
    }
    if (!list.length) return
    await this.swarm.dht.mutablePut(this.identity.keyPair, value, { seq: Date.now() })
  }

  /** Alguien sin ser miembro llamó a la puerta: se mira si dejó su petición en el buzón (con tope, para que no se pueda abusar). */
  _knock(hex) {
    if (this.stopped || this._pending() || !this.swarm || !HEX64.test(hex)) return
    const now = Date.now()
    if ((this.knocks.get(hex) || 0) > now - 20000) return
    this.knockLog = this.knockLog.filter((t) => t > now - 60000)
    if (this.knockLog.length >= 20) return
    this.knockLog.push(now)
    if (this.knocks.size > 500) this.knocks.clear()
    this.knocks.set(hex, now)
    this._fetchJoin(hex).catch(() => {})
  }

  async _fetchJoin(hex) {
    const r = await this.swarm.dht.mutableGet(Buffer.from(hex, 'hex'), { latest: true })
    if (!r?.value || this.stopped || this._pending()) return
    let arr
    try { arr = JSON.parse(Buffer.from(r.value).toString('utf8')) } catch { return }
    if (!Array.isArray(arr) || arr.length > 4) return
    const tag = this._roomTag()
    const mine = arr.find((x) => x && x.r === tag && x.e && x.e.a === hex && x.e.t === 'gov' && x.e.k === 'join')
    if (mine) this._ingest(null, [mine.e]) // la firma la comprueba el registro; solo entra una petición de entrada de quien llamó
  }

  /** Ya soy miembro (o la sala es de las de antes): empiezo a anunciarme y aceptar llamadas. */
  _joined() {
    if (!this.joining) return
    this.joining = false
    clearInterval(this.joinTimer)
    MAILBOX.get(this.id)?.delete(this._roomTag())
    if (this.swarm && this.discovery) {
      const prev = this.discovery
      this.discovery = this.swarm.join(topicOf(this.groupKey), { server: true, client: true })
      prev.destroy().catch(() => {})
    }
    this.emit('joined')
  }

  /** Quien ya es miembro y estaba rechazado (cuando llamó aún no lo era) puede volver a intentarlo. */
  _unbanAllowed(S) {
    for (const info of this.swarm?.peers?.values() ?? []) {
      const hex = Buffer.from(info.publicKey).toString('hex')
      if (info.banned && S.members.has(hex) && !S.expelled.has(hex)) info.ban(false)
    }
  }

  _onPeerClose(peer) {
    if (!this.all.delete(peer)) return
    this.limited.delete(peer)
    this.ports.peerClosed(peer)
    this.rot.peerClosed(peer)
    if (this.peers.get(peer.id) === peer) this.lat.peerGone(peer.id)
    this.blobs.abortFrom(peer.id)
    for (const [h, w] of [...this.wanted]) if (w.peerId === peer.id) this.wanted.delete(h)
    for (const set of this.waiters.values()) set.delete(peer)
    if (this.peers.get(peer.id) === peer) {
      this.peers.delete(peer.id)
      this.lastSeen.set(peer.id, Date.now())
      this.xfer.peerGone(peer.id)
      this.relay.peerLeft(peer.id)
      this._emitMembers()
      this.emit('status', this.status())
      this.emit('peer-left', peer.id)
    }
  }

  _onMessage(peer, m) {
    if (!m || typeof m !== 'object') return
    if (!peer.ready) {
      if (m.t !== 'hello' || typeof m.proof !== 'string') return peer.close()
      if (this.banned.has(peer.id)) { this._sendGov(peer); peer.send({ t: 'bye' }); return peer.finish() } // expulsado: se entera y se le cierra
      const want = Buffer.from(proofOf(this.groupKey, peer.conn.handshakeHash))
      const got = Buffer.from(m.proof)
      if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
        // ¿Uno de los dos va con una llave antigua? (alguien que estuvo ausente durante una renovación): solo se intercambia el gobierno
        if (this._oldKeyPeer(peer, m)) return this._onLimited(peer)
        return peer.close() // llave distinta
      }
      if (m.v !== PROTOCOL) { // es de los nuestros (conoce la llave) pero con otra versión de la app: avisar, no callar
        this.mismatch = { v: m.v, at: Date.now() }
        this.emit('status', this.status())
        return peer.close()
      }
      // Tiene la llave, pero la sala no lo conoce como miembro: solo se intercambia el gobierno (para que pueda pedir entrar y
      // enterarse del resultado). No se le manda historial, canales, nombres, presencia ni archivos, y nada que escriba se acepta.
      if (this._notMember(peer.id)) { peer.helloMsg = m; return this._onLimited(peer, 'pending') }
      return this._ready(peer, m)
    }
    if (peer.limited && m.t !== 'ev' && m.t !== 'evs' && m.t !== 'gsync' && m.t !== 'more' && m.t !== 'bye') return // solo gobierno
    switch (m.t) {
      case 'sync': return this._onSync(peer, m)
      case 'gsync': return this._onGovSync(peer, m)
      case 'more': return this._onMore(peer)
      case 'xo': if (!this.policy('envio')) return; return this.xfer.onMessage(peer, m) // la sala votó no permitir ofertas de archivos
      case 'xa': case 'xn': case 'xc': case 'xe': case 'xd': return this.xfer.onMessage(peer, m)
      case 'lat': return this.lat.onMessage(peer, m) // latencias (lat.js): solo números, por la conexión directa
      case 'rcv': // recuperación de cuenta con amigos (recovery.js): solo por la conexión directa y con la identidad de la conexión
        if (m.d && typeof m.d === 'object' && JSON.stringify(m.d).length <= REC_LIMITS.MAX_MSG) this.emit('rcv', peer.id, m.d)
        return
      case 'pt': return this.ports.onMessage(peer, m.d) // puertos compartidos (portproto.js): solo por la conexión directa y con la identidad de la conexión
      case 'wr': // alojamiento rotativo (hostrot.js): solo por la conexión directa y con la identidad de la conexión; el esquema lo valida el módulo
        if (m.d && typeof m.d === 'object' && JSON.stringify(m.d).length <= ROT_LIM.MSG_MAX) this.rot.onMessage(peer, m.d)
        return
      case 'resync': return peer.send({ t: 'sync', vec: this.store.vector() }) // me admitieron: pide de nuevo todo lo que te faltaba
      case 'ev': return this._ingest(peer, [m.e])
      case 'evs': return Array.isArray(m.list) && this._ingest(peer, m.list.slice(0, 500))
      case 'want': return this._onWant(peer, m)
      case 'pres':
        peer.voice = cleanVoice(m.voice)
        return this._emitMembers()
      case 'sig':
        {
          const len = JSON.stringify(m.data ?? null).length
          if (len < 64 * 1024 && peer.sigBytes.take(len, Date.now())) this.emit('signal', peer.id, m.data)
        }
        return
      case 'rc': // control remoto de pantalla (src/core/rcproto.js): solo por la conexión directa y con la identidad de la conexión
        if (m.d?.k === 'req' && !this.policy('control')) return // la sala votó no permitir el control remoto: ni se pregunta
        if (m.d && typeof m.d === 'object' && JSON.stringify(m.d).length <= (m.d.k === 'cs' || m.d.k === 'cr' ? RC_CLIP_BYTES : 2048)) this.emit('rc', peer.id, m.d)
        return
      case 'typ':
        if (typeof m.ch === 'string' && CHAN_ID.test(m.ch)) this.emit('typing', peer.id, m.ch)
        return
      case 'rpr': return this.relay.onPresence(peer, m)
      case 'rsg': return this.relay.onSignal(peer, m)
      case 'bw': return this._onBlobWant(peer, m.h)
      case 'bmiss':
        if (typeof m.h === 'string') { peer.misses.set(m.h, Date.now()); if (this.wanted.get(m.h)?.peerId === peer.id) this.wanted.delete(m.h) }
        return
      case 'bye': return peer.close()
    }
  }

  /** La conexión ya es de un amigo de verdad (miembro): se sincroniza todo y se le ve en línea. */
  _ready(peer, m) {
    peer.ready = true
    peer.name = typeof m.name === 'string' ? m.name.slice(0, LIMITS.name) : null
    peer.app = typeof m.app === 'string' && /^[0-9A-Za-z.+-]{1,20}$/.test(m.app) ? m.app : null
    peer.voice = cleanVoice(m.voice)
    const old = this.peers.get(peer.id)
    this.peers.set(peer.id, peer)
    if (old && old !== peer) old.close()
    peer.send({ t: 'sync', vec: this.store.vector() })
    this.relay.peerJoined(peer.id)
    this.relay.greet(peer)
    this._emitMembers()
    this.emit('status', this.status())
    this.ports.peerJoined(peer) // lo que se haya compartido con él
    this.rot.peerJoined(peer) // anuncios y copias del alojamiento rotativo
    this.emit('peer-joined', peer.id)
    this.lat.peerJoined(peer) // medida rápida de la latencia con el que acaba de conectar
  }

  /** Lo admitieron mientras estaba conectado: la misma conexión pasa a ser de un amigo, sin cortar ni volver a conectar. */
  _promote(peer) {
    if (peer.closed || peer.limited !== 'pending' || !peer.helloMsg) return
    this.limited.delete(peer)
    peer.limited = false
    this._ready(peer, peer.helloMsg)
    peer.send({ t: 'resync' })
  }

  // ───────────────────────── replicación ─────────────────────────

  /** Solo el gobierno que le falta (para quien aún no es miembro o va con una llave antigua). */
  _onGovSync(peer, m) {
    this._serveHistory(peer, m, true)
  }

  _onSync(peer, m) {
    this._serveHistory(peer, m, false)
    this._pumpBlobs()
  }

  /**
   * Responde a una petición de historial. Una petición de 260 bytes puede costar el historial entero, así que: cada conexión tiene
   * un ritmo de peticiones y un presupuesto de bytes por segundo; cuando se acaba, se responde `more` (diminuto) y quien pide
   * vuelve a pedir en un momento con lo que ya tenga (el vector). Una conexión que abusa solo consigue ese ritmo.
   */
  _serveHistory(peer, m, govOnly) {
    if (!peer.syncReq.take(1, Date.now())) return
    const vec = cleanVector(m.vec)
    // Primero el gobierno (es poco y decide si quien pide ya es miembro: no puede esperar a que pase todo el historial) y luego el resto
    for (const govPass of govOnly ? [true] : [true, false]) {
      for (const batch of this.store.missingFor(vec)) {
        const list = batch.filter((e) => (e.t === 'gov') === govPass)
        if (!list.length) continue
        const size = Math.min(JSON.stringify(list).length, this.syncLimits.bytesBurst >> 1) // un lote más grande que el presupuesto no se serviría nunca: se cuenta como mucho la mitad
        if (!peer.syncBytes.take(size, Date.now())) return peer.send({ t: 'more' })
        peer.send({ t: 'evs', list })
      }
    }
  }

  /** Quien me atiende se quedó sin presupuesto: pido de nuevo, con lo que ya tengo, dentro de un momento. */
  _onMore(peer) {
    if (peer.moreTimer) return
    peer.moreTimer = setTimeout(() => {
      peer.moreTimer = null
      if (!peer.closed) peer.send({ t: peer.limited ? 'gsync' : 'sync', vec: this.store.vector() })
    }, this.syncLimits.retryMs)
    peer.moreTimer.unref?.()
  }

  _onWant(peer, m) {
    if (!HEX64.test(m.a) || !Number.isInteger(m.from) || m.from < 1) return
    const list = this.store.range(m.a, m.from, 200)
    if (list.length) peer.send({ t: 'evs', list })
  }

  /**
   * Topes para quien no es miembro (con votaciones) o para un autor nuevo (sin ellas): la firma solo prueba quién lo escribió, no que sea
   * de la sala, y sin tope bastaría inventar autores para llenar el disco de todos. Es un tope y no un rechazo: un mensaje de alguien
   * recién admitido puede llegar antes que la votación que lo admite, y se vuelve a pedir al admitirlo (`_refreshGov`).
   */
  _strangerOk(peer, raw) {
    const a = raw && raw.a
    if (typeof a !== 'string') return true // lo descarta el registro
    const g = this.gov
    const known = this.store.counts.get(a) || 0
    if (g?.governed) {
      if (g.members.has(a) || a === this.id) return true
      if (known === 0 && this.strangers.size >= STRANGER.authors) { this._quotaDrops = true; return false }
      if (known >= STRANGER.perAuthor || (peer && peer.strangerEv >= STRANGER.perConn)) { this._quotaDrops = true; return false }
      return true
    }
    if (known === 0 && a !== this.id && this.store.counts.size >= STRANGER.openAuthors) return false
    return true
  }

  _ingest(peer, list) {
    if (peer?.limited) list = list.filter((e) => e && e.t === 'gov') // de quien aún no es miembro (o va con una llave antigua) solo se acepta gobierno
    const fresh = []
    for (const raw of list) {
      if (!this._strangerOk(peer, raw)) continue
      if (this.store.add(raw) !== 'new') continue
      if (this.gov?.governed && !this.gov.members.has(raw.a) && raw.a !== this.id) { this.strangers.add(raw.a); if (peer) peer.strangerEv++ } // cuenta solo lo que de verdad se guardó
      const ev = this.store.events.get(`${raw.a}:${raw.n}`)
      fresh.push(ev)
      this.emit('event', ev)
      if (ev.t === 'prof') this._emitMembers()
      // ¿hueco en la cadena de ese autor? pídelo a quien nos lo mandó.
      const have = this.store.contig.get(ev.a) || 0
      if (peer && ev.n > have + 1 && peer.gapAsked.get(ev.a) !== have + 1) {
        peer.gapAsked.set(ev.a, have + 1)
        peer.send({ t: 'want', a: ev.a, from: have + 1 })
      }
    }
    if (!fresh.length) return
    // Reenvío en "flood": si algún vecino no nos conoce a todos, igualmente le llega.
    this._broadcast(fresh.length === 1 ? { t: 'ev', e: fresh[0] } : { t: 'evs', list: fresh }, peer)
    const govs = fresh.filter((e) => e.t === 'gov')
    if (govs.length) {
      this._toLimited({ t: 'evs', list: govs }, peer)
      this._refreshGov()
    }
    for (const ev of fresh) {
      if (peer && ev.att) for (const a of ev.att) if (isAuto(a) && this._autoOk(ev.ts)) this._wantBlob(a, peer)
      if (peer && ev.t === 'prof' && ev.av) this._wantBlob({ h: ev.av, size: ev.avs }, peer)
    }
    if (this._dmLoose.size && this.store.counts.size !== this._dmLooseAt) { this._dmLooseAt = this.store.counts.size; this._relinkDms() } // llegó gente nueva: quizá es a quien le escribí
  }

  // ───────────────────────── gobierno de la sala (gov.js) ─────────────────────────
  // Aquí se APLICA lo que gov.js deriva del registro: se corta a los expulsados, se oculta a los callados, se cambia de llave
  // cuando una decisión lo exige y se entrega la llave nueva a quien estuvo ausente. Las reglas viven en gov.js.

  _govFile() { return path.join(this.dir, 'gov.json') }

  _loadGovMeta() {
    try { this.govMeta = this.vault.readJson(this._govFile(), 'gov') || {} } catch { this.govMeta = {} }
    if (typeof this.govMeta !== 'object' || Array.isArray(this.govMeta)) this.govMeta = {}
    this.hadHistory = this.store.events.size > 0 // antes de que esta ejecución escriba nada: ¿es una sala que ya tenía historia?
    if (this.govMeta.seen === undefined) { this.govMeta.seen = Date.now(); this._saveGovMeta() }
  }

  _saveGovMeta() {
    try { this.vault.writeJson(this._govFile(), this.govMeta, 'gov') } catch {}
  }

  _liveOldKeys() {
    const now = Date.now()
    this.oldKeys = this.oldKeys.filter((k) => k.until > now)
    return this.oldKeys
  }

  _joinGrace({ key }) {
    if (this.stopped || this.graceDiscs.has(key)) return
    this.graceDiscs.set(key, this.swarm.join(topicOf(key), { server: true, client: false }))
  }

  _startGov() {
    this.govTimer = setInterval(() => this._govTick(), this.govOpts.tickMs)
    this.govTimer.unref?.()
    if (!this.gov.governed) {
      if (this.founder) this.constitute()
      else if (this.hadHistory) {
        // Sala de antes de las votaciones: la constituye el primero que arranca, pero se espera un poco por si otra persona ya lo hizo
        this.constituteTimer = setTimeout(() => { if (!this.stopped && !this.gov.governed) this.constitute() }, this.govOpts.constituteMs)
        this.constituteTimer.unref?.()
      }
    }
  }

  _govTick() {
    if (this.stopped) return
    this._refreshGov() // por si algo cambió solo con el tiempo: caduca una votación o una sanción
    if (this.joining && !this.gov.governed && this.peers.size > 0) { // me dejaron entrar y la sala no tiene votaciones: es de las de antes
      this.legacySeen = this.legacySeen || Date.now()
      if (Date.now() - this.legacySeen > 2500) this._joined()
    }
    this._coverTick()
    const live = new Set(this._liveOldKeys().map((k) => k.key))
    for (const [key, d] of this.graceDiscs) if (!live.has(key)) { d.destroy().catch(() => {}); this.graceDiscs.delete(key) }
  }

  /** Recalcula el gobierno con todo lo que se sabe y aplica los cambios. */
  _refreshGov() {
    if (this.stopped || !this.store) return
    const prev = this.gov
    const S = G.derive(this.store.gov, { pinnedGen: this.govMeta.gen || null, now: Date.now(), cfg: this.govOpts.cfg })
    if (S.governed && !this.govMeta.gen) { this.govMeta.gen = S.genesis.id; this._saveGovMeta() } // la primera constitución que se ve queda fijada
    const grew = S.governed && prev?.governed && S.members.size > prev.members.size
    this.gov = S
    this.strangers = S.governed ? new Set([...this.store.counts.keys()].filter((a) => !S.members.has(a))) : new Set()
    if (grew && this._quotaDrops) { // se descartó algo por los topes y ahora hay miembros nuevos: se vuelve a pedir
      this._quotaDrops = false
      for (const p of this.peers.values()) p.send({ t: 'sync', vec: this.store.vector() })
    }
    this.store.hide = S.governed ? (ev) => G.hidden(S, ev, (e) => this.store.effTs(e)) : null
    this._applyGov(prev, S)
    this._emitGov()
  }

  _applyGov(prev, S) {
    if (this.joining && S.governed && S.members.has(this.id)) this._joined() // me han admitido (o ya lo era)
    if (!S.governed) return
    this._unbanAllowed(S)
    for (const id of S.expelled.keys()) if (!this.banned.has(id)) { this.banned.add(id); this._cutOff(id) }
    if (S.expelled.has(this.id) && !this.expelledMe) {
      this.expelledMe = true
      this.emit('expelled', { at: S.expelled.get(this.id).at })
    }
    this._adoptEpoch()
    this._epochTick()
    this._enforceMembership(prev, S)
    this.ports.recheck() // quien ya no es miembro deja de usar lo compartido, al momento
    this.rot.recheck()
    this._requestEntry(S)
    this._noticeGov(prev, S)
  }

  /**
   * Quien aún no es miembro no recibe nada de la sala. Al activarse las votaciones se cortan las conexiones normales con quien no
   * lo es (al volver a conectar queda como «limitada»); y cuando un limitado pasa a ser miembro se le abre del todo sin cortar.
   */
  _enforceMembership(prev, S) {
    if (!prev?.governed) for (const p of [...this.peers.values()]) if (!S.members.has(p.id)) p.close()
    for (const p of [...this.limited]) if (p.limited === 'pending' && S.members.has(p.id) && !S.expelled.has(p.id)) this._promote(p)
    // Si acabo de ser admitido, pido otra vez todo lo que me faltaba a quienes ya me tenían como amigo
    const was = !!prev?.governed && prev.members.has(this.id)
    if (S.members.has(this.id) && !was && prev?.governed) for (const p of this.peers.values()) p.send({ t: 'sync', vec: this.store.vector() })
  }

  /** Quien tiene la llave pero aún no es miembro pide entrar (solo): los miembros lo votan. Si caduca sin aprobarse, vuelve a pedirlo. */
  _requestEntry(S) {
    if (this.stopped || !S.governed || S.members.has(this.id) || S.expelled.has(this.id) || S.admissionOf(this.id)) return
    if (Date.now() - this.joinAt < 30000) return
    this.joinAt = Date.now()
    this._author({ t: 'gov', k: 'join', name: this.name })
  }

  // ── Representantes: votan por quien está ausente, nunca por quien está conectado ──

  /** ¿Está conectado ahora mismo (directamente o a través de otro amigo)? */
  _online(id) {
    return id === this.id || this.peers.has(id) || this.relay.reachable().has(id)
  }

  /** Lleva sin conexión el tiempo suficiente (así un corte de unos segundos no cuenta). Si acabo de arrancar, aún no lo sé. */
  _absent(id) {
    return !this._online(id) && Date.now() - (this.lastSeen.get(id) ?? this.startedAt) >= this.govOpts.offlineMs
  }

  /** Quienes me eligieron representante, siguen en la votación P sin haber votado y están ausentes. */
  _absentRepresented(P) {
    const S = this.gov
    const out = []
    for (const [d, x] of S.delegations) {
      if (x.to === this.id && P.Eset.has(d) && !S.expelled.has(d) && !P.votes.has(d) && this._absent(d)) out.push(d)
    }
    return out.sort()
  }

  /** Si voté y alguien que me eligió se ha quedado ausente mientras la votación sigue abierta, mi voto pasa a contar también por él. */
  _coverTick() {
    const S = this.gov
    if (this.stopped || !S?.governed || !S.members.has(this.id) || S.expelled.has(this.id)) return
    for (const P of S.proposals.values()) {
      const mine = P.status === 'open' ? P.votes.get(this.id) : null
      if (!mine) continue
      const covered = [...P.proxy].filter(([, x]) => x.by === this.id).map(([d]) => d)
      const fresh = this._absentRepresented(P).filter((d) => !covered.includes(d))
      if (fresh.length) this._author({ t: 'gov', k: 'vote', p: P.id, y: mine.y, f: [...covered, ...fresh].sort() })
    }
  }

  /** Se le cuentan las votaciones (para que sepa por qué) y se le cierra la conexión. */
  _cutOff(id) {
    for (const p of [...this.all]) {
      if (p.id !== id) continue
      this._sendGov(p)
      p.send({ t: 'bye' })
      p.finish()
    }
  }

  _sendGov(peer) {
    const list = this.store.gov
    for (let i = 0; i < list.length; i += 200) peer.send({ t: 'evs', list: list.slice(i, i + 200) })
  }

  _toLimited(msg, except = null) {
    for (const p of this.limited) if (p !== except) p.send(msg)
  }

  /** ¿Una de las dos partes va con una llave antigua de la otra? Se comprueba con las pruebas de la conexión. */
  _oldKeyPeer(peer, m) {
    const hash = peer.conn.handshakeHash
    const eq = (a, b) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y) }
    for (const k of this._liveOldKeys()) if (eq(proofOf(k.key, hash), m.proof)) return true // él va atrasado: tiene una llave nuestra anterior
    if (Array.isArray(m.proofs)) { // yo voy atrasado: mi llave es una anterior suya
      const mine = proofOf(this.groupKey, hash)
      if (m.proofs.slice(0, 4).some((x) => typeof x === 'string' && eq(x, mine))) return true
    }
    return false
  }

  /**
   * Conexión «limitada»: solo se intercambia el gobierno. `kind` 'old': llave antigua (ahí viaja la llave nueva);
   * 'pending': tiene la llave actual pero aún no es miembro (ahí viaja su petición de entrada y el resultado de la votación).
   */
  _onLimited(peer, kind = 'old') {
    peer.ready = true
    peer.limited = kind
    this.limited.add(peer)
    this._sendGov(peer)
    peer.send({ t: 'gsync', vec: this.store.vector() }) // y pide su gobierno por si va por delante (p. ej. lo admitieron mientras yo estaba fuera)
    this._emitMembers()
  }

  /** Nueva llave de la sala (sellada para cada miembro que se queda). Solo se adopta la última lista: son independientes. */
  _adoptEpoch() {
    const S = this.gov
    if (this.expelledMe) return
    const last = [...S.epochs].reverse().find((e) => e.ready)
    if (!last || last.n <= this.epoch || !last.remaining.includes(this.id)) return
    const mine = last.winner.box.find((b) => b[0] === this.id)
    const key = mine ? dmcrypto.open(this.identity.keyPair.secretKey, last.winner.a, mine[1]) : null
    if (!key || !HEX64.test(key)) return
    if (key === this.groupKey) { this.epoch = last.n; return } // ya estaba en esa llave (entró con una invitación reciente)
    this._rekey(key, last.n, last.remaining)
  }

  _rekey(key, n, remaining) {
    const old = this.groupKey
    this.oldKeys = [{ key: old, until: Date.now() + G.DEFAULTS.GRACE_MS }, ...this._liveOldKeys()].slice(0, 4)
    this.groupKey = key
    this.epoch = n
    if (this.swarm) { // al arrancar aún no hay red: start() se unirá directamente al tema nuevo
      const prevDisc = this.discovery
      this.discovery = this.swarm.join(topicOf(key), { server: true, client: true })
      const grace = () => this._joinGrace({ key: old }) // el tema anterior se sigue escuchando, solo como servidor, para entregar la llave a los ausentes
      if (prevDisc) prevDisc.destroy().then(grace, grace)
      else grace()
      this.discovery.refresh?.().catch(() => {})
    }
    for (const p of [...this.all]) if (!p.limited && p.id !== this.id && !remaining.includes(p.id)) this._cutOff(p.id) // quien no se queda (los que aún esperan entrar, los expulsados) se queda fuera
    // Las conexiones «de gracia» eran para recibir la llave: se cierran para que los demás vuelvan a conectar como amigos con la nueva
    for (const p of [...this.limited]) p.close()
    this.emit('rekey', { key, oldKeys: this.oldKeys.map((k) => ({ ...k })), epoch: n })
  }

  /** Si hay una llave pendiente y me toca el turno, la creo y la publico sellada para cada miembro que se queda. */
  _epochTick() {
    const S = this.gov
    if (!S?.governed || this.expelledMe) return
    const e = G.pendingEpoch(S)
    if (!e || e.n !== this.epoch + 1 || !e.remaining.includes(this.id)) return
    if (this.store.gov.some((g) => g.a === this.id && g.k === 'epoch' && g.p === e.p)) return // ya la publiqué
    const turnMs = { ...G.DEFAULTS, ...this.govOpts.cfg }.TURN_MS
    const turn = Math.max(e.at, e.notBefore) + G.rank(e.remaining, e.p, this.id) * turnMs // el 0 publica enseguida; si no está, el siguiente tras un rato
    if (Date.now() < turn) return
    const key = crypto.randomBytes(32).toString('hex')
    const box = e.remaining.map((id) => [id, dmcrypto.seal(this.identity.keyPair.secretKey, id, key)])
    this._author({ t: 'gov', k: 'epoch', p: e.p, box })
  }

  _noticeGov(prev, S) {
    if (!prev?.governed) return
    const items = []
    for (const P of S.proposals.values()) {
      const old = prev.proposals.get(P.id)
      const v = G.proposalView(S, P, this.id)
      if (!old && P.status === 'open' && P.a !== this.id) items.push({ k: 'new', ...v })
      if (P.status === 'approved' && (!old || old.status !== 'approved')) items.push({ k: 'decision', ...v })
    }
    if (items.length) this.emit('gov-notice', items)
  }

  _emitGov() {
    const view = this.govView()
    const sig = JSON.stringify(view)
    if (sig === this._govSig) return
    this._govSig = sig
    this.emit('gov', view)
    this._emitMembers()
  }

  _govOf(id) {
    const S = this.gov
    const now = Date.now()
    return { role: G.roleOf(S, id, now), muted: G.sanctionOf(S, id, 'callar', now), silenced: G.sanctionOf(S, id, 'silenciar', now) }
  }

  // ── lo que usa la interfaz ──

  govView() {
    const v = { ...G.view(this.gov, this.id, Date.now()), me_id: this.id, epoch: this.epoch, expelledMe: this.expelledMe, entering: this._pending() }
    if (v.entering && !this.gov?.governed) v.me = { ...v.me, role: 'pendiente' } // aún no sé nada de la sala (no me he conectado con nadie): para mí y para la interfaz, estoy esperando
    return v
  }

  /** Cuánto hay que esperar y por qué, o null si se puede proponer (para avisar antes de abrir el cuadro). */
  govCheck(f) {
    if (!this.gov?.governed) return 'off'
    return this.gov.check(this.id, Date.now(), f)
  }

  /** Lo mismo que govCheck, pero con el motivo en palabras (null si se puede proponer). */
  govWhy(f) {
    const err = this.govCheck(f)
    return err ? GOV_ERRORS[err] || GOV_ERRORS.bad : null
  }

  propose(f) {
    const why = this.govWhy(f)
    if (why) throw new Error(why)
    const ev = this._author({ t: 'gov', k: 'prop', s: f.s, w: f.w ?? null, d: f.d || 0, ...(f.x ? { x: f.x } : {}) })
    this._coverTick() // quien propone vota a favor: también cuenta por sus representados ausentes
    return ev
  }

  vote(p, y) {
    const P = this.gov?.proposals.get(p)
    if (!P || P.status !== 'open') throw new Error('Esa votación ya no está abierta.')
    if (!P.Eset.has(this.id) || this.gov.expelled.has(this.id)) throw new Error('En esta votación no puedes votar.')
    // Mi voto cuenta también por quienes me eligieron representante y ahora están ausentes (nunca por quien está conectado)
    const prev = P.votes.get(this.id)
    const keep = prev && prev.y === !!y ? [...P.proxy].filter(([, x]) => x.by === this.id).map(([d]) => d) : [] // si cambio de voto, solo valen los ausentes de ahora
    const f = [...new Set([...keep, ...this._absentRepresented(P)])].sort()
    return this._author({ t: 'gov', k: 'vote', p, y: !!y, ...(f.length ? { f } : {}) })
  }

  /** Elegir (o quitar con null) a quien vota por mí cuando no estoy conectado. */
  delegate(w) {
    if (G.roleOf(this.gov, this.id) !== 'miembro') throw new Error('Solo pueden elegir representante los miembros de la sala.')
    if (w !== null && w !== undefined && (!HEX64.test(w) || w === this.id || !this.gov.members.has(w) || this.gov.expelled.has(w))) throw new Error('Esa persona no puede ser tu representante.')
    return this._author({ t: 'gov', k: 'dele', w: w || null })
  }

  /** Activa las votaciones: los miembros iniciales son quienes han escrito en los últimos 90 días (los demás piden entrar y se votan). */
  constitute() {
    if (this.gov?.governed) return null
    const now = Date.now()
    const ms = new Set([this.id])
    for (const [id, ts] of this.store.lastActivity()) if (now - ts < 90 * 24 * 3600 * 1000 && !this.banned.has(id)) ms.add(id)
    return this._author({ t: 'gov', k: 'gen', ms: [...ms].slice(0, G.MAX_MEMBERS) })
  }

  /** Lo ocurrido desde la última vez que se miró (para avisar a quien estuvo ausente). */
  govDigest() { return this.gov?.governed ? G.digest(this.gov, this.id, this.govMeta.seen || 0) : [] }

  govSeen(ts = Date.now()) { this.govMeta.seen = ts; this._saveGovMeta() }

  // ───────────────────────── adjuntos ─────────────────────────

  /** ¿Se baja solo un adjunto de este mensaje? Solo lo reciente y mientras haya espacio (`blobPolicy` lo pone la aplicación). */
  _autoOk(ts) {
    return ts > Date.now() - 30 * 24 * 3600 * 1000 && this.blobPolicy()
  }

  /** Adjuntos que no se liberan nunca: avatares y lo de los mensajes fijados. */
  protectedBlobs() {
    const keep = new Set()
    for (const n of this.store.names.values()) if (n.av) keep.add(n.av)
    for (const [id, pin] of this.store.pins) { const ev = pin.on ? this.store.events.get(id) : null; if (ev?.att) for (const a of ev.att) keep.add(a.h) }
    return keep
  }

  _wantBlob(att, peer) {
    if (this.blobs.has(att.h) || this.wanted.has(att.h)) return
    const at = peer.misses.get(att.h)
    if (at && Date.now() - at < 60000) return
    this.wanted.set(att.h, { size: att.size, peerId: peer.id })
    peer.send({ t: 'bw', h: att.h })
  }

  _pumpBlobs(only = null) {
    const peers = [...this.peers.values()]
    if (!peers.length) return
    let i = 0
    for (const { a: att, ts } of this.store.attachmentsDated()) {
      if (only ? att.h !== only : !(isAuto(att) && this._autoOk(ts))) continue // los archivos grandes o no imagen, y lo antiguo, solo se bajan al pedirlos
      if (this.blobs.has(att.h) || this.wanted.has(att.h)) continue
      for (let k = 0; k < peers.length; k++) {
        const p = peers[(i + k) % peers.length]
        const at = p.misses.get(att.h)
        if (at && Date.now() - at < 60000) continue
        this._wantBlob(att, p)
        break
      }
      i++
    }
  }

  _onBlobWant(peer, h) {
    if (typeof h !== 'string' || !HEX64.test(h)) return
    if (this.blobs.has(h)) return void this._serveBlob(peer, h)
    if (this.wanted.has(h)) { // lo estamos bajando: se lo daremos en cuanto lo tengamos
      if (!this.waiters.has(h)) this.waiters.set(h, new Set())
      this.waiters.get(h).add(peer)
      return
    }
    peer.send({ t: 'bmiss', h })
  }

  async _serveBlob(peer, h) {
    try {
      const total = this.blobs.size(h)
      let offset = 0
      for await (const chunk of this.blobs.stream(h)) {
        if (peer.closed) return
        await peer.write(encodeBlob(h, offset, total, chunk))
        offset += chunk.length
      }
    } catch {}
  }

  _onBlobFrame(peer, h, offset, total, data) {
    const w = this.wanted.get(h)
    if (!w || w.peerId !== peer.id || total !== w.size) return
    if (offset === 0) this.blobs.begin(h, total, peer.id)
    const r = this.blobs.write(h, offset, data)
    if (r === 'done') {
      this.wanted.delete(h)
      this.emit('blob', h)
      for (const p of this.waiters.get(h) || []) this._serveBlob(p, h)
      this.waiters.delete(h)
    } else if (r === 'bad') {
      this.wanted.delete(h)
    }
  }
}

module.exports = { ChatNode }
