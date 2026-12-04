'use strict'
// Compartir un puerto con la sala (el protocolo y sus reglas están en portproto.js).
//
// ANFITRIÓN: ofrece un servicio de SU equipo a miembros concretos. Solo se conecta a 127.0.0.1 (o ::1) y SOLO al número de puerto que la
// persona eligió: no existe ningún parámetro que permita otra dirección. Cada conexión de un cliente se autoriza al abrirse (¿es miembro
// ahora? ¿está en la lista? ¿sigue activo lo compartido? ¿límites?) y todo lo demás se descarta.
// CLIENTE: solo abre un puerto en SU equipo (127.0.0.1) cuando la persona pulsa «Usar», nunca porque se lo ofrezcan.
// Todo viaja por la conexión directa (cifrada y autenticada por la clave de cada miembro) y NUNCA por el relé de un tercero: quien recibe
// se fía de la clave de la conexión. Nadie ve la dirección (IP) de nadie.
//
// TCP: cada conexión local es un «canal». Control de flujo por créditos (el receptor confirma lo que ya escribió en su socket local): ni un
// cliente ni un anfitrión modificado pueden hacer crecer la memoria del otro. Cierre con semicierre (FIN) en cada sentido.
// UDP: cada origen local es un «flujo»; sin control de flujo (como UDP), con límite de ritmo y descarte si la conexión va saturada.
const net = require('net')
const dgram = require('dgram')
const { encodePort } = require('./frames')
const P = require('./portproto')

const HEX64 = /^[0-9a-f]{64}$/
const LOOP4 = '127.0.0.1'
const LOOP6 = '::1'
const mono = () => Number(process.hrtime.bigint() / 1_000_000n) // reloj monótono: cambiar la hora del sistema no alarga ni acorta plazos
const isLoop = (a) => a === LOOP4 || a === LOOP6 || a === '::ffff:127.0.0.1'

/** ¿Escucha algo en este puerto del propio equipo? (solo para avisar al crear; no es una barrera). */
function probeTcp(port, ms = 700) {
  return new Promise((resolve) => {
    const s = net.connect({ host: LOOP4, port })
    const done = (v) => { s.destroy(); resolve(v) }
    s.setTimeout(ms, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

class Ports {
  /** @param {import('./node').ChatNode} node */
  constructor(node) {
    this.node = node
    this.limits = P.LIMITS
    /** Diálogo de confirmación de la aplicación: async (info) => true/false. SIN él no se puede compartir nada (falla cerrado). */
    this.consent = null
    this.acceptOffers = true // ¿se guardan y se enseñan las ofertas de los amigos?
    this.shares = new Map() // id -> lo que yo ofrezco
    this.hosted = new Map() // `${peer}:${c}` -> canal (soy anfitrión)
    this.offers = new Map() // `${anfitrión}:${id}` -> lo que me ofrecen
    this.clientChans = new Map() // `${anfitrión}:${c}` -> canal (soy cliente)
    this.states = new WeakMap() // Peer -> estado de control (ventana, ritmos, abusos)
    this.noticeAt = new Map() // `${peer}:${share}` -> cuándo se avisó la última vez de una conexión suya
    this.lastRepeat = mono()
    this.creating = false // solo un diálogo de confirmación a la vez
    this.createBucket = new P.Bucket(P.LIMITS.CREATE_RATE, P.LIMITS.CREATE_BURST, mono()) // no se puede llenar la pantalla de diálogos
    this.seq = 1 + Math.floor(Math.random() * 1_000_000)
    this.stopped = false
    this.sweeper = setInterval(() => this._sweep(), 2000)
    this.sweeper.unref?.()
  }

  _emit(ev) { this.node.emit('ports', ev) }
  _changed() { this._emit({ kind: 'change' }) }

  // ───────────── comprobaciones comunes ─────────────

  /** ¿Esta conexión es de un miembro con el que se puede hablar? */
  _ready(peer) {
    return !!peer && peer.ready === true && !peer.limited && !peer.closed && !peer.ending && this.node.peers.get(peer.id) === peer && !this.node._pending()
  }

  _ps(peer) {
    let s = this.states.get(peer)
    if (!s) {
      const t = mono()
      s = { inflight: 0, blocked: false, paused: new Set(), open: new P.Bucket(this.limits.OPEN_RATE, this.limits.OPEN_BURST, t), udp: new P.Bucket(this.limits.UDP_PPS, this.limits.UDP_BURST, t), bad: 0, badAt: t, muteUntil: 0 }
      this.states.set(peer, s)
      peer.conn.on('drain', () => { s.blocked = false; this._resumeCheck(peer) })
    }
    return s
  }

  /** Un mensaje o una trama que no es de los nuestros: a la larga, esa persona se ignora un rato. */
  _bad(peer) {
    const s = this._ps(peer)
    const t = mono()
    if (t - s.badAt > 60_000) { s.bad = 0; s.badAt = t }
    if (++s.bad > this.limits.BAD_MSGS) { s.muteUntil = t + 60_000; s.bad = 0; this._closeAllOf(peer) }
  }

  _send(peer, d) { peer.send({ t: 'pt', d }) }

  /** ¿Puede esa persona usar lo que ofrezco ahora mismo? */
  _allowed(share, peer) {
    const n = this.node
    if (!this._ready(peer)) return false
    const id = peer.id
    if (id === n.id || n.banned.has(id)) return false
    const S = n.gov
    if (S?.governed && (!S.members.has(id) || S.expelled.has(id))) return false
    if (!n.policy('puertos')) return false // la sala votó no permitir compartir puertos: lo ya abierto se cierra en `recheck`
    return share.all || share.allow.has(id)
  }

  _isKnownMember(id) {
    const S = this.node.gov
    if (S?.governed) return S.members.has(id) && !S.expelled.has(id)
    return this.node.store.names.has(id) || this.node.peers.has(id)
  }

  _nameOf(id) { return this.node.store.names.get(id)?.name || this.node.peers.get(id)?.name || 'Amigo ' + String(id).slice(0, 4) }

  // ───────────── ANFITRIÓN: lo que ofrezco ─────────────

  /**
   * Ofrece un puerto de este equipo. Pide confirmación con el diálogo de la aplicación (que debe ser NATIVO: la interfaz no puede
   * contestarlo). Con varios protocolos se crea un puerto compartido por cada uno, con una sola confirmación.
   * @param {{port:number, name?:string, protos?:string[], all?:boolean, allow?:string[]}} o
   * @param {{confirmed?:boolean}} [opts] `confirmed: true` SOLO lo puede pasar código del proceso principal que ya ha pedido la
   *   confirmación a la persona con su ventana propia (los servidores de juego de `gamemain.js`, que la guardan por servidor); el IPC
   *   `ports:create` no lo pasa nunca (`test/ports.node.test.js` y e2e2 `puertos` lo comprueban).
   * @returns {Promise<object[]>} lo creado
   */
  async create(o = {}, opts = {}) {
    const n = this.node
    if (this.stopped) throw new Error('La sala está cerrada.')
    if (n._pending()) throw new Error('Aún no te han admitido en la sala: los miembros están votando tu entrada.')
    if (!n.policy('puertos')) throw new Error('Esta sala ha votado no permitir compartir puertos.')
    const port = o.port
    if (!P.isPort(port)) throw new Error('El puerto debe ser un número entre 1 y 65535.')
    const protos = [...new Set(Array.isArray(o.protos) && o.protos.length ? o.protos : ['tcp'])]
    if (!protos.length || protos.length > 2 || !protos.every(P.isProto)) throw new Error('Elige TCP, UDP o los dos.')
    const all = o.all === true
    const allow = [...new Set(Array.isArray(o.allow) ? o.allow : [])].filter((x) => typeof x === 'string' && HEX64.test(x) && x !== n.id && this._isKnownMember(x))
    if (!all && !allow.length) throw new Error('Elige con quién compartirlo.')
    if (allow.length > this.limits.MAX_ALLOW) throw new Error(`Como mucho ${this.limits.MAX_ALLOW} personas a la vez.`)
    const name = P.cleanName(o.name || '') || `Puerto ${port}`
    const confirmed = opts?.confirmed === true && !P.sensitiveReason(port) // lo ya confirmado jamás cubre un puerto delicado (SSH, bases de datos…)
    if (!confirmed && typeof this.consent !== 'function') throw new Error('No hay forma de pedirte confirmación: no se comparte nada.') // falla cerrado
    if (!confirmed && this.creating) throw new Error('Ya hay una confirmación abierta: respóndela primero.')
    this._checkRoom(port, protos)
    if (!confirmed) {
      if (!this.createBucket.take(1, mono())) throw new Error('Demasiados intentos seguidos: espera un momento.')
      const info = {
        name, port, protos, all, sensitive: P.sensitiveReason(port),
        people: all ? [] : allow.map((id) => ({ id, name: this._nameOf(id) }))
      }
      this.creating = true
      let verdict
      try { verdict = await this.consent(info) } finally { this.creating = false }
      const accepted = verdict === true || (verdict && typeof verdict === 'object' && verdict.ok === true)
      if (!accepted) throw new Error('No has confirmado: no se comparte nada.')
    }
    if (this.stopped || n._pending()) throw new Error('La sala ya no está disponible.')
    this._checkRoom(port, protos) // pasó tiempo mientras se decidía
    const still = allow.filter((id) => this._isKnownMember(id)) // solo quienes SIGUEN siendo miembros
    if (!all && !still.length) throw new Error('Ya no queda nadie de los que elegiste en la sala.')
    const made = []
    for (const proto of protos) {
      const share = { id: P.newShareId(), proto, port, name, all, allow: new Set(still), at: Date.now(), opened: 0, active: new Set(), offered: new Set(), bytesIn: 0, bytesOut: 0 }
      this.shares.set(share.id, share)
      made.push(share)
      for (const peer of this.node.peers.values()) if (this._allowed(share, peer)) this._offerTo(peer, share)
    }
    this._changed()
    return made.map((s) => this._publicShare(s))
  }

  /** Topes y duplicados (se comprueba antes de preguntar y otra vez después, porque mientras se decide puede cambiar). */
  _checkRoom(port, protos) {
    if (this.shares.size + protos.length > this.limits.MAX_SHARES) throw new Error(`Ya compartes ${this.shares.size} puertos: deja de compartir alguno antes.`)
    for (const proto of protos) for (const s of this.shares.values()) if (s.port === port && s.proto === proto) throw new Error(`Ya compartes el puerto ${port} (${proto.toUpperCase()}).`)
    for (const off of this.offers.values()) if (off.use?.port === port && protos.includes(off.proto)) throw new Error(`El puerto ${port} es un túnel que tú mismo estás usando: no se puede volver a compartir.`)
  }

  _offerTo(peer, share) {
    share.offered.add(peer.id)
    this._send(peer, { k: 'offer', id: share.id, p: share.proto, n: share.name, h: share.port })
  }

  /** Una conexión nueva con un miembro: se le ofrece lo que se haya compartido con él. */
  peerJoined(peer) {
    if (this.stopped) return
    for (const share of this.shares.values()) if (this._allowed(share, peer)) this._offerTo(peer, share)
    // Si ese anfitrión nos había ofrecido cosas y volvió, sus ofertas vuelven a estar disponibles cuando las repita
  }

  /** Deja de compartir: avisa, corta lo que hubiera en marcha y se olvida. */
  stopShare(id) {
    const share = this.shares.get(id)
    if (!share) return false
    this.shares.delete(id)
    for (const chan of [...share.active]) this._closeChan(chan, { notify: true })
    for (const pid of share.offered) { const peer = this.node.peers.get(pid); if (peer && !peer.closed) this._send(peer, { k: 'revoke', id }) }
    this._changed()
    return true
  }

  /**
   * Cambia con quién se comparte algo YA compartido (solo código del proceso principal: los servidores de juego de `gamemain.js`; el IPC
   * `ports:*` no lo expone). Nunca AMPLÍA lo que la persona confirmó: `gamemain` solo lo usa dentro de «toda la sala», que es lo que se
   * confirmó al abrir el servidor. Quien deja de poder usarlo pierde lo abierto y la oferta al momento (`recheck`); a quien pasa a poder se le ofrece.
   * Con `all: false` y nadie en la lista no lo usa nadie más que yo.
   * @param {string} id
   * @param {{all?:boolean, allow?:string[]}} o
   */
  setAccess(id, o = {}) {
    const share = this.shares.get(id)
    if (!share || this.stopped) return false
    const all = o.all === true
    const allow = [...new Set(Array.isArray(o.allow) ? o.allow : [])].filter((x) => typeof x === 'string' && HEX64.test(x) && x !== this.node.id && this._isKnownMember(x)).slice(0, this.limits.MAX_ALLOW)
    share.all = all
    share.allow = new Set(all ? [] : allow)
    for (const peer of this.node.peers.values()) if (this._allowed(share, peer) && !share.offered.has(peer.id)) this._offerTo(peer, share)
    this.recheck()
    this._changed()
    return true
  }

  _publicShare(s) {
    const per = new Map()
    for (const ch of s.active) per.set(ch.peerId, (per.get(ch.peerId) || 0) + 1)
    return {
      id: s.id, proto: s.proto, port: s.port, name: s.name, all: s.all, allow: [...s.allow], at: s.at,
      conns: s.active.size, opened: s.opened, bytesIn: s.bytesIn, bytesOut: s.bytesOut,
      peers: [...per].map(([id, count]) => ({ id, name: this._nameOf(id), count }))
    }
  }

  // ───────────── ANFITRIÓN: lo que piden los clientes ─────────────

  _hostOpen(peer, m) {
    const s = this._ps(peer)
    const deny = (w) => this._send(peer, { k: 'err', c: m.c, w })
    const share = this.shares.get(m.id)
    if (!share || !this._allowed(share, peer)) return deny('denied') // lo mismo si no existe que si no tienes permiso: no se cuenta qué hay
    const key = `${peer.id}:${m.c}`
    if (this.hosted.has(key)) return this._bad(peer) // un canal que ya existe
    if (!s.open.take(1, mono())) return deny('rate')
    const per = [...this.hosted.values()]
    const nShare = per.filter((c) => c.peerId === peer.id && c.share === share.id).length
    const nPeer = per.filter((c) => c.peerId === peer.id).length
    if (nShare >= this.limits.CHANS_PER_SHARE || nPeer >= this.limits.CHANS_PER_PEER || per.length >= this.limits.CHANS_TOTAL) return deny('limit')
    const chan = this._newChan({ role: 'host', peer, key, c: m.c, proto: share.proto, share: share.id })
    this.hosted.set(key, chan)
    share.active.add(chan)
    share.opened++
    if (share.proto === 'tcp') this._hostConnectTcp(peer, share, chan)
    else this._hostOpenUdp(peer, share, chan)
    this._notice(peer, share)
  }

  _notice(peer, share) {
    const k = `${peer.id}:${share.id}`
    const t = mono()
    if (t - (this.noticeAt.get(k) ?? -1e12) < this.limits.CONN_NOTICE_MS) return
    this.noticeAt.set(k, t)
    this._emit({ kind: 'conn', share: share.id, name: share.name, port: share.port, proto: share.proto, peer: peer.id, peerName: this._nameOf(peer.id) })
  }

  _hostConnectTcp(peer, share, chan) {
    const fail = (w) => { if (chan.state === 'connecting') { this._send(peer, { k: 'err', c: chan.c, w }); this._dropChan(chan) } }
    chan.timer = setTimeout(() => fail('timeout'), this.limits.CONNECT_MS)
    const attempt = (host) => {
      if (chan.state === 'closed') return
      const sock = net.connect({ host, port: share.port, allowHalfOpen: true })
      chan.sock = sock
      sock.setNoDelay(true)
      sock.once('connect', () => {
        if (chan.state !== 'connecting') return sock.destroy()
        clearTimeout(chan.timer)
        chan.state = 'open'
        this._send(peer, { k: 'ok', c: chan.c })
        this._wireTcp(peer, chan)
      })
      sock.once('error', (e) => {
        if (chan.state !== 'connecting') return
        if (host === LOOP4 && (e.code === 'ECONNREFUSED' || e.code === 'EADDRNOTAVAIL')) { sock.destroy(); return attempt(LOOP6) } // el servicio puede escuchar solo en ::1
        sock.destroy()
        fail(e.code === 'ECONNREFUSED' ? 'refused' : 'gone')
      })
    }
    attempt(LOOP4)
  }

  _hostOpenUdp(peer, share, chan) {
    const fail = (w) => { if (chan.state === 'connecting') { this._send(peer, { k: 'err', c: chan.c, w }); this._dropChan(chan) } }
    let sock
    try { sock = dgram.createSocket('udp4') } catch { return fail('gone') }
    chan.sock = sock
    chan.pre = []
    sock.on('error', () => {}) // «puerto inalcanzable» al contestar a alguien que ya no escucha: no corta el flujo
    sock.on('message', (msg) => {
      if (chan.state !== 'open') return
      chan.last = mono()
      this._udpOut(peer, chan, msg)
    })
    sock.once('error', () => fail('gone'))
    sock.bind(0, LOOP4, () => {
      if (chan.state !== 'connecting') return
      sock.connect(share.port, LOOP4, () => {
        if (chan.state !== 'connecting') return
        chan.state = 'open'
        chan.last = mono()
        this._send(peer, { k: 'ok', c: chan.c })
        for (const d of chan.pre.splice(0)) this._udpSendLocal(chan, d)
      })
    })
  }

  // ───────────── CLIENTE: lo que me ofrecen y lo que uso ─────────────

  _onOffer(peer, m) {
    if (!this.acceptOffers || !this.node.policy('puertos')) return
    const key = `${peer.id}:${m.id}`
    const had = this.offers.get(key)
    if (had) {
      if (had.proto !== m.p) return this._bad(peer) // el mismo id con otro protocolo: no es de fiar
      const changed = had.name !== m.n || had.hint !== m.h || had.down
      had.name = m.n; had.hint = m.h; had.down = false; had.downAt = 0
      if (changed) this._changed()
      return
    }
    const fromHost = [...this.offers.values()].filter((o) => o.hostId === peer.id).length
    if (fromHost >= this.limits.MAX_OFFERS_FROM || this.offers.size >= this.limits.MAX_OFFERS) return
    const offer = { key, hostId: peer.id, id: m.id, proto: m.p, name: m.n, hint: m.h, at: Date.now(), down: false, downAt: 0, use: null }
    this.offers.set(key, offer)
    this._emit({ kind: 'offer', hostId: peer.id, hostName: this._nameOf(peer.id), id: m.id, proto: m.p, name: m.n, hint: m.h })
    this._changed()
  }

  _onRevoke(peer, m) {
    const key = `${peer.id}:${m.id}`
    const offer = this.offers.get(key)
    if (!offer) return
    this._dropOffer(offer)
    this._emit({ kind: 'revoke', hostId: peer.id, hostName: this._nameOf(peer.id), id: m.id, name: offer.name })
    this._changed()
  }

  _dropOffer(offer) {
    this._closeUse(offer)
    this.offers.delete(offer.key)
  }

  /**
   * Abre un puerto en ESTE equipo (solo 127.0.0.1) para usar lo que ofrece un amigo. Solo por orden expresa de la persona.
   * @returns {Promise<{port:number, moved:boolean}>} `moved`: el puerto que se pidió estaba ocupado y se usó otro
   */
  async use(hostId, shareId, o = {}) {
    const offer = this.offers.get(`${hostId}:${shareId}`)
    if (!offer) throw new Error('Esa oferta ya no existe.')
    if (offer.use) throw new Error('Ya lo estás usando.')
    if (offer.down) throw new Error(`${this._nameOf(hostId)} no está conectado ahora mismo.`)
    if ([...this.offers.values()].filter((x) => x.use).length >= this.limits.MAX_USES) throw new Error(`Ya usas ${this.limits.MAX_USES} puertos a la vez: deja de usar alguno.`)
    let want = Number.isInteger(o.port) && o.port >= 1024 && o.port <= 65535 ? o.port : 0 // por debajo de 1024 hacen falta permisos: se elige otro
    if (want && [...this.shares.values()].some((s) => s.port === want && s.proto === offer.proto)) want = 0 // el que tú mismo compartes
    if (want && P.sensitiveReason(want)) want = 0 // el anfitrión no elige que se abra en tu equipo el puerto de un servicio delicado (Docker, bases de datos…): se usa uno al azar
    const use = { port: 0, moved: false, conns: new Set(), flows: new Map(), bytesIn: 0, bytesOut: 0, server: null, sock: null }
    const bind = (port) => (offer.proto === 'tcp' ? this._listenTcp(offer, use, port) : this._listenUdp(offer, use, port))
    try { await bind(want) } catch (e) {
      if (!want || e.code !== 'EADDRINUSE') throw this._listenError(e)
      use.moved = true
      try { await bind(0) } catch (e2) { throw this._listenError(e2) }
    }
    if (this.stopped || !this.offers.has(offer.key) || offer.use) { this._closeUse({ ...offer, use }); throw new Error('La oferta cambió mientras se abría el puerto.') }
    offer.use = use
    this._changed()
    return { port: use.port, moved: use.moved }
  }

  _listenError(e) { return new Error(e.code === 'EADDRINUSE' ? 'Ese puerto está ocupado en tu equipo.' : `No se pudo abrir el puerto en tu equipo (${e.code || e.message}).`) }

  _listenTcp(offer, use, port) {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true })
      server.once('error', (e) => { reject(e) })
      server.listen({ host: LOOP4, port, exclusive: true }, () => {
        server.removeAllListeners('error')
        server.on('error', () => {})
        use.server = server
        use.port = server.address().port
        server.on('connection', (sock) => this._clientAccept(offer, use, sock))
        resolve()
      })
    })
  }

  _listenUdp(offer, use, port) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false })
      sock.once('error', (e) => { try { sock.close() } catch {} reject(e) })
      sock.bind({ address: LOOP4, port, exclusive: true }, () => {
        sock.removeAllListeners('error')
        sock.on('error', () => {})
        use.sock = sock
        use.port = sock.address().port
        sock.on('message', (msg, rinfo) => this._clientDatagram(offer, use, msg, rinfo))
        resolve()
      })
    })
  }

  /** Una conexión local nueva al puerto que abrí: se la pido al anfitrión y se espera su «ok» sin leer nada. */
  _clientAccept(offer, use, sock) {
    sock.on('error', () => {})
    sock.setNoDelay(true)
    const peer = this.node.peers.get(offer.hostId)
    const refuse = () => sock.destroy()
    if (!isLoop(sock.remoteAddress) || offer.down || offer.use !== use || !this._ready(peer)) return refuse()
    if (use.conns.size >= this.limits.CHANS_PER_SHARE || this._clientCount(offer.hostId) >= this.limits.CHANS_PER_PEER) return refuse()
    const chan = this._newChan({ role: 'client', peer, key: '', c: this._nextChan(offer.hostId), proto: 'tcp', share: offer.id })
    chan.key = `${offer.hostId}:${chan.c}`
    chan.offer = offer
    chan.use = use
    chan.sock = sock
    use.conns.add(chan)
    this.clientChans.set(chan.key, chan)
    chan.timer = setTimeout(() => { if (chan.state === 'connecting') this._closeChan(chan, { notify: true }) }, this.limits.OK_MS)
    this._send(peer, { k: 'open', id: offer.id, c: chan.c })
  }

  _clientDatagram(offer, use, msg, rinfo) {
    if (!isLoop(rinfo.address) || msg.length > this.limits.CHUNK) return
    const peer = this.node.peers.get(offer.hostId)
    if (offer.down || offer.use !== use || !this._ready(peer)) return
    const s = this._ps(peer)
    if (!s.udp.take(1, mono())) return
    let flow = use.flows.get(rinfo.port)
    if (!flow) {
      if (use.flows.size >= this.limits.CHANS_PER_SHARE || this._clientCount(offer.hostId) >= this.limits.CHANS_PER_PEER) return
      if (mono() < (use.failedUntil || 0)) return // el anfitrión acaba de rechazar uno: no se insiste a ritmo de paquetes
      flow = this._newChan({ role: 'client', peer, key: '', c: this._nextChan(offer.hostId), proto: 'udp', share: offer.id })
      flow.key = `${offer.hostId}:${flow.c}`
      flow.offer = offer
      flow.use = use
      flow.sock = use.sock
      flow.localPort = rinfo.port
      flow.pre = []
      use.flows.set(rinfo.port, flow)
      use.conns.add(flow)
      this.clientChans.set(flow.key, flow)
      flow.timer = setTimeout(() => { if (flow.state === 'connecting') this._closeChan(flow, { notify: true }) }, this.limits.OK_MS)
      this._send(peer, { k: 'open', id: offer.id, c: flow.c })
    }
    flow.last = mono()
    use.bytesOut += msg.length
    if (flow.state === 'connecting') { if (flow.pre.length < this.limits.UDP_PRE) flow.pre.push(Buffer.from(msg)); return }
    this._udpOut(peer, flow, msg)
  }

  /** Deja de usar un puerto ofrecido: cierra el puerto local y todo lo que hubiera pasando por él. */
  stopUse(hostId, shareId) {
    const offer = this.offers.get(`${hostId}:${shareId}`)
    if (!offer?.use) return false
    this._closeUse(offer)
    this._changed()
    return true
  }

  _closeUse(offer) {
    const use = offer.use
    if (!use) return
    offer.use = null
    for (const chan of [...use.conns]) this._closeChan(chan, { notify: true })
    try { use.server?.close() } catch {}
    try { use.sock?.close() } catch {}
  }

  _clientCount(hostId) { let n = 0; for (const c of this.clientChans.values()) if (c.peerId === hostId) n++; return n }

  _nextChan(hostId) {
    for (let i = 0; i < 1000; i++) {
      this.seq = this.seq >= 0x7fffffff ? 1 : this.seq + 1
      if (!this.clientChans.has(`${hostId}:${this.seq}`)) return this.seq
    }
    return 1 + Math.floor(Math.random() * 0x7ffffffe)
  }

  // ───────────── mensajes de control ─────────────

  /** Un mensaje `pt` de un miembro (la conexión ya está autenticada: `peer.id` es su clave). */
  onMessage(peer, d) {
    if (this.stopped || !this._ready(peer)) return
    const s = this._ps(peer)
    if (mono() < s.muteUntil) return
    const m = P.cleanMsg(d)
    if (!m) return this._bad(peer)
    switch (m.k) {
      // ── del anfitrión (soy cliente) ──
      case 'offer': return this._onOffer(peer, m)
      case 'revoke': return this._onRevoke(peer, m)
      case 'ok': return this._clientOk(peer, m)
      case 'err': return this._clientErr(peer, m)
      case 'hclose': return this._fin(this.clientChans.get(`${peer.id}:${m.c}`), peer)
      case 'hack': return this._ack(this.clientChans.get(`${peer.id}:${m.c}`), peer, m.n)
      // ── del cliente (soy anfitrión) ──
      case 'open': return this._hostOpen(peer, m)
      case 'cclose': return this._fin(this.hosted.get(`${peer.id}:${m.c}`), peer)
      case 'cack': return this._ack(this.hosted.get(`${peer.id}:${m.c}`), peer, m.n)
    }
  }

  _clientOk(peer, m) {
    const chan = this.clientChans.get(`${peer.id}:${m.c}`)
    if (!chan || chan.state !== 'connecting' || chan.peer !== peer) return
    clearTimeout(chan.timer)
    chan.state = 'open'
    chan.last = mono()
    if (chan.proto === 'tcp') this._wireTcp(peer, chan)
    else for (const d of chan.pre.splice(0)) this._udpOut(peer, chan, d)
  }

  _clientErr(peer, m) {
    const chan = this.clientChans.get(`${peer.id}:${m.c}`)
    if (!chan || chan.peer !== peer || chan.state !== 'connecting') return
    if (chan.proto === 'udp' && chan.use) chan.use.failedUntil = mono() + 5000
    this._closeChan(chan, { notify: false })
  }

  /** El otro lado terminó de enviar (FIN): se cierra el nuestro con orden, para que llegue todo lo pendiente. */
  _fin(chan, peer) {
    if (!chan || chan.peer !== peer || chan.state === 'closed') return
    if (chan.proto === 'udp' || chan.state === 'connecting') return this._closeChan(chan, { notify: false }) // antes del «ok» = el otro se rindió
    chan.finRecv = true
    try { chan.sock.end() } catch {}
  }

  _ack(chan, peer, n) {
    if (!chan || chan.peer !== peer || chan.state !== 'open' || chan.proto !== 'tcp') return
    if (n > chan.inflight) { this._bad(peer); return this._closeChan(chan, { notify: true }) } // confirma más de lo que se envió
    chan.inflight -= n
    this._ps(peer).inflight -= n
    this._resumeCheck(peer)
  }

  // ───────────── datos ─────────────

  /** Una trama de datos (tipo 4). `fromClient`: la manda quien usa el puerto; yo soy entonces el anfitrión. */
  onData(peer, fromClient, c, data) {
    if (this.stopped || !this._ready(peer)) return
    const s = this._ps(peer)
    if (mono() < s.muteUntil) return
    // Una tabla para cada papel: un canal mío como cliente no se puede tocar con datos «del cliente» y al revés
    const chan = (fromClient ? this.hosted : this.clientChans).get(`${peer.id}:${c}`)
    if (!chan || chan.peer !== peer || chan.state !== 'open') return // llegan tramas de canales ya cerrados: normal
    if (data.length > this.limits.CHUNK) { this._bad(peer); return this._closeChan(chan, { notify: true }) }
    if (chan.proto === 'udp') {
      if (!s.udp.take(1, mono())) return
      chan.last = mono()
      return this._udpLocal(chan, data)
    }
    chan.rx += data.length
    if (chan.rx > this.limits.WINDOW) { this._bad(peer); return this._closeChan(chan, { notify: true }) } // no respeta la ventana (un emisor honrado nunca la supera: ver _pump)
    this._count(chan, 'in', data.length)
    const len = data.length
    chan.sock.write(data, (err) => {
      if (chan.state === 'closed') return
      chan.rx -= len
      if (err) return this._closeChan(chan, { notify: true })
      chan.ackBuf += len
      if (!chan.ackTimer) chan.ackTimer = setImmediate(() => this._flushAck(chan))
    })
  }

  _flushAck(chan) {
    chan.ackTimer = null
    if (chan.state !== 'open' || !chan.ackBuf) return
    const peer = chan.peer
    if (this.node.peers.get(chan.peerId) !== peer || peer.closed || peer.ending) return
    const n = chan.ackBuf
    chan.ackBuf = 0
    this._send(peer, { k: chan.role === 'host' ? 'hack' : 'cack', c: chan.c, n })
  }

  _count(chan, dir, n) {
    if (chan.role === 'host') { const sh = this.shares.get(chan.share); if (sh) { if (dir === 'in') sh.bytesIn += n; else sh.bytesOut += n } }
    else if (chan.use) { if (dir === 'in') chan.use.bytesOut += n; else chan.use.bytesIn += n }
  }

  /** Enlaza un socket TCP ya conectado con el canal: lo que sale de él va al otro lado, con ventana. */
  _wireTcp(peer, chan) {
    const sock = chan.sock
    sock.on('data', (buf) => {
      if (chan.state !== 'open') return
      if (this.node.peers.get(chan.peerId) !== peer || peer.closed || peer.ending || peer.conn.destroyed) return this._closeChan(chan, { notify: false })
      chan.outq.push(buf)
      this._pump(peer, chan)
    })
    sock.on('end', () => { // la aplicación local terminó de enviar: FIN hacia el otro lado, DESPUÉS de todo lo que quede en cola
      chan.endPending = true
      this._pump(peer, chan)
    })
    sock.on('error', () => {})
    sock.on('close', (hadError) => this._localClosed(chan, hadError))
    if (chan.role === 'client') sock.resume()
  }

  /**
   * Saca lo que haya en la cola de salida del canal sin pasar NUNCA de la ventana (ni la del canal ni la de toda la persona) ni
   * escribir más allá de lo que la conexión admite. Un emisor así jamás hace que el receptor acumule más de WINDOW bytes sin escribir.
   */
  _pump(peer, chan) {
    if (chan.state !== 'open' || chan.pumping) return
    chan.pumping = true
    try {
      const s = this._ps(peer)
      while (chan.outq.length && !s.blocked) {
        const room = Math.min(this.limits.WINDOW - chan.inflight, this.limits.PEER_WINDOW - s.inflight, this.limits.CHUNK)
        if (room <= 0) break
        const head = chan.outq[0]
        let part
        if (head.length <= room) { part = head; chan.outq.shift() } else { part = head.subarray(0, room); chan.outq[0] = head.subarray(room) }
        chan.inflight += part.length
        s.inflight += part.length
        this._count(chan, 'out', part.length)
        if (!peer.conn.write(encodePort(chan.role === 'client', chan.c, part))) s.blocked = true
      }
      if (chan.outq.length) { // no cabe todo: la aplicación local se frena hasta que lleguen confirmaciones
        if (!chan.paused) { chan.paused = true; chan.sock.pause() }
        s.paused.add(chan)
      } else {
        if (chan.endPending && !chan.finSent) { chan.finSent = true; this._send(peer, { k: chan.role === 'host' ? 'hclose' : 'cclose', c: chan.c }) }
        if (chan.closing) return this._closeChan(chan, { notify: false }) // el socket local ya se cerró y todo salió
        if (chan.paused && chan.inflight < this.limits.WINDOW && s.inflight < this.limits.PEER_WINDOW && !s.blocked) { chan.paused = false; s.paused.delete(chan); chan.sock.resume() }
      }
    } finally { chan.pumping = false }
  }

  _resumeCheck(peer) {
    const s = this.states.get(peer)
    if (!s || s.blocked || !s.paused.size) return
    for (const chan of [...s.paused]) {
      if (chan.state !== 'open') { s.paused.delete(chan); continue }
      this._pump(peer, chan)
      if (s.blocked) break
    }
  }

  // ───────────── UDP ─────────────

  /** Un datagrama de mi lado local hacia el otro extremo. Si la conexión va saturada se descarta, como haría UDP. */
  _udpOut(peer, chan, msg) {
    if (msg.length > this.limits.CHUNK || peer.closed || peer.ending || peer.conn.destroyed || (peer.conn.writableLength || 0) > this.limits.UDP_MAX_BACKLOG) return
    peer.conn.write(encodePort(chan.role === 'client', chan.c, msg))
    this._count(chan, 'out', msg.length)
  }

  /** Un datagrama que llegó del otro extremo: se entrega a mi lado local. */
  _udpLocal(chan, data) {
    this._count(chan, 'in', data.length)
    if (chan.role === 'host') this._udpSendLocal(chan, data)
    else { try { chan.use.sock.send(data, chan.localPort, LOOP4) } catch {} }
  }

  _udpSendLocal(chan, data) {
    if (chan.state === 'connecting') { if (chan.pre.length < this.limits.UDP_PRE) chan.pre.push(Buffer.from(data)); return }
    try { chan.sock.send(data) } catch {}
  }

  // ───────────── canales ─────────────

  _newChan({ role, peer, key, c, proto, share }) {
    return {
      role, peer, peerId: peer.id, key, c, proto, share, state: 'connecting', sock: null, timer: null, ackTimer: null,
      inflight: 0, rx: 0, ackBuf: 0, paused: false, outq: [], endPending: false, pumping: false, closing: false, closeTimer: null, finSent: false, finRecv: false, last: mono(), pre: null, offer: null, use: null, localPort: 0
    }
  }

  /** El socket local se cerró del todo (la aplicación local, o nosotros): el canal se acaba. */
  _localClosed(chan, hadError = true) {
    if (chan.state === 'closed') return
    // Cierre limpio con datos aún en cola (el servicio escribió y cerró, y la ventana no dejó sacarlo todo): se termina de enviar y
    // solo después se libera el canal. Con error (RST) no hay nada que esperar. Si el otro lado no confirma nunca, se rinde a los 60 s.
    if (!hadError && chan.state === 'open' && chan.proto === 'tcp' && (chan.outq.length || (chan.endPending && !chan.finSent))) {
      chan.closing = true
      chan.closeTimer = setTimeout(() => this._closeChan(chan, { notify: true }), 60_000)
      return
    }
    this._closeChan(chan, { notify: chan.state === 'open' && !chan.finSent })
  }

  /** Cierra un canal que aún no llegó a abrirse (sin avisar). */
  _dropChan(chan) { this._closeChan(chan, { notify: false }) }

  /**
   * Cierra un canal: lo saca de las tablas, devuelve su ventana, cierra el socket local (los UDP compartidos no) y, si se pide,
   * avisa al otro lado (que lo cierra con orden).
   */
  _closeChan(chan, { notify }) {
    if (chan.state === 'closed') return
    const was = chan.state
    chan.state = 'closed'
    clearTimeout(chan.timer)
    clearTimeout(chan.closeTimer)
    clearImmediate(chan.ackTimer)
    const peer = chan.peer
    const s = this.states.get(peer)
    if (s) { s.inflight = Math.max(0, s.inflight - chan.inflight); s.paused.delete(chan) }
    chan.inflight = 0
    chan.outq = []
    ;(chan.role === 'host' ? this.hosted : this.clientChans).delete(chan.key)
    if (chan.role === 'host') this.shares.get(chan.share)?.active.delete(chan)
    else if (chan.use) { chan.use.conns.delete(chan); if (chan.proto === 'udp') chan.use.flows.delete(chan.localPort) }
    if (notify && was !== 'closed' && this.node.peers.get(chan.peerId) === peer && !peer.closed) {
      this._send(peer, { k: chan.role === 'host' ? 'hclose' : 'cclose', c: chan.c })
      chan.finSent = true
    }
    if (chan.proto === 'tcp') { try { chan.sock?.destroy() } catch {} } else if (chan.role === 'host') { try { chan.sock?.close() } catch {} }
    if (s) this._resumeCheck(peer)
  }

  _closeAllOf(peer) {
    for (const chan of [...this.hosted.values(), ...this.clientChans.values()]) if (chan.peer === peer) this._closeChan(chan, { notify: true })
  }

  /** Se cerró una conexión con un miembro (o se sustituyó por otra): todo lo que iba por ella se corta y su oferta espera un poco. */
  peerClosed(peer) {
    if (this.stopped) return
    for (const chan of [...this.hosted.values(), ...this.clientChans.values()]) if (chan.peer === peer) this._closeChan(chan, { notify: false })
    this.states.delete(peer)
    if (this.node.peers.get(peer.id) && this.node.peers.get(peer.id) !== peer) return // ya hay otra conexión con esa persona
    let touched = false
    for (const offer of this.offers.values()) if (offer.hostId === peer.id && !offer.down) { offer.down = true; offer.downAt = mono(); touched = true }
    if (touched) this._changed()
  }

  /** La sala cambió de miembros: quien ya no puede usar algo deja de poder, al momento. */
  recheck() {
    if (this.stopped) return
    for (const chan of [...this.hosted.values()]) {
      const share = this.shares.get(chan.share)
      if (!share || !this._allowed(share, chan.peer)) this._closeChan(chan, { notify: true })
    }
    for (const share of this.shares.values()) for (const pid of [...share.offered]) {
      const peer = this.node.peers.get(pid)
      if (peer && this._allowed(share, peer)) continue
      share.offered.delete(pid) // ya no puede: si aún guardaba la oferta, se le retira
      if (peer && !peer.closed) this._send(peer, { k: 'revoke', id: share.id })
    }
  }

  _sweep() {
    if (this.stopped) return
    const t = mono()
    for (const chan of [...this.hosted.values(), ...this.clientChans.values()]) {
      if (chan.proto === 'udp' && chan.state === 'open' && t - chan.last > this.limits.UDP_IDLE_MS) this._closeChan(chan, { notify: true })
    }
    let touched = false
    for (const offer of [...this.offers.values()]) {
      if (offer.down && t - offer.downAt > this.limits.OFFER_GRACE_MS) {
        this._dropOffer(offer)
        this._emit({ kind: 'revoke', hostId: offer.hostId, hostName: this._nameOf(offer.hostId), id: offer.id, name: offer.name })
        touched = true
      }
    }
    for (const [k, at] of this.noticeAt) if (t - at > 10 * 60_000) this.noticeAt.delete(k)
    if (t - this.lastRepeat >= this.limits.OFFER_REPEAT_MS) { // se repiten las ofertas: quien no pudo recibirlas a la primera (aún no sabía que es miembro, o tenía las ofertas desactivadas) las recibe ahora
      this.lastRepeat = t
      for (const share of this.shares.values()) for (const peer of this.node.peers.values()) if (this._allowed(share, peer)) this._offerTo(peer, share)
    }
    if (touched) this._changed()
  }

  // ───────────── lo que ve la interfaz ─────────────

  snapshot() {
    return {
      accept: this.acceptOffers,
      shares: [...this.shares.values()].map((s) => this._publicShare(s)),
      offers: [...this.offers.values()].map((o) => ({
        hostId: o.hostId, hostName: this._nameOf(o.hostId), id: o.id, proto: o.proto, name: o.name, hint: o.hint, down: o.down,
        use: o.use ? { port: o.use.port, moved: o.use.moved, conns: o.use.conns.size, bytesIn: o.use.bytesIn, bytesOut: o.use.bytesOut } : null
      }))
    }
  }

  /** Para pruebas: lo que hay vivo ahora mismo. */
  debug() { return { shares: this.shares.size, hosted: this.hosted.size, offers: this.offers.size, clientChans: this.clientChans.size } }

  /** Cierra todo (se deja la sala, se cierra la aplicación, se recarga la interfaz). */
  stop() {
    if (this.stopped) return
    for (const share of [...this.shares.values()]) this.stopShare(share.id)
    for (const offer of [...this.offers.values()]) this._dropOffer(offer)
    for (const chan of [...this.hosted.values(), ...this.clientChans.values()]) this._closeChan(chan, { notify: false })
    this.stopped = true
    clearInterval(this.sweeper)
  }
}

module.exports = { Ports, probeTcp, mono }
