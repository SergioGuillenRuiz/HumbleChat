'use strict'
// Recuperar tu cuenta con amigos — el gestor de este equipo, que hace dos papeles a la vez (ver recovery.js para el formato):
//
//  DUEÑO  Reparte la clave K en partes entre amigos que están conectados (`setup`), mantiene al día la copia cifrada que guardan cuando
//         cambian tus llaves de sala (`refresh`) y puede retirarles todo (`revoke`). K se queda en este equipo, cifrada en disco: si el equipo
//         se pierde, se recupera con las partes de los amigos.
//  CUSTODIO  Guarda una parte (y la copia cifrada) de otra persona (`accept`: a mano, o sola con `autoKeep`, que es lo normal) y, cuando esa
//         persona se lo pide desde un equipo nuevo, se la entrega (`help`) — la operación delicada: solo tras un diálogo del sistema
//         (Cancelar por defecto) y avisando antes a la sala para que el dueño verdadero (si sigue teniendo su equipo) lo vea.
//  Lo normal es que nadie elija nada: `recoveryauto.js` reparte la cuenta entre los amigos que están conectados y la va reparando.
//
// Todo viaja por conexiones directas con miembros (`rcvSend`); quien manda es la clave de la conexión, nunca lo que diga el mensaje.
// Sin Electron: el diálogo, los nodos y la DHT llegan por parámetros, para poder probarlo.
const path = require('path')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const backup = require('./backup')
const R = require('./recovery')
const { sendHelp } = require('./recoverysession')
const { Bucket } = require('./portproto')

const HEX64 = /^[0-9a-f]{64}$/
const mono = () => Number(process.hrtime.bigint() / 1_000_000n)

const LIMITS = Object.freeze({
  MAX_ITEMS: 16, // partes de otras personas que se guardan
  MAX_PER_OWNER: 2, // de una misma persona (el reparto vigente y, un momento, el anterior)
  MAX_PENDING: 8, // peticiones de guardar sin contestar
  MAX_TOTAL_B64: 2 * 1024 * 1024, // espacio total de copias ajenas
  PENDING_TTL_MS: 7 * 24 * 3600 * 1000,
  HELP_BURST: 3, // veces que se puede intentar entregar una parte seguidas…
  HELP_RATE: 1 / 600, // …y después una cada 10 minutos
  BAD_MSGS: 20,
  REFRESH_MIN_MS: 60_000 // no se reenvía la copia más a menudo que esto
})

class Recovery extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir carpeta donde se guarda recovery.json (la de la identidad: es de la cuenta, no de una sala)
   * @param {string} o.identityDir
   * @param {import('./vault').Vault} o.vault
   * @param {() => Array} o.getRooms salas de esta cuenta (RoomStore.list())
   * @param {(roomId:string) => import('./node').ChatNode|null} o.getNode
   */
  constructor({ dir, identityDir, vault, getRooms, getNode, getAnyNode = () => null, now = Date.now }) {
    super()
    Object.assign(this, { dir, identityDir, vault, getRooms, getNode, getAnyNode, now })
    this.file = path.join(dir, 'recovery.json')
    this.limits = LIMITS
    /** Diálogo del sistema para entregar una parte: async (info) => true/false. SIN él nunca se entrega nada (falla cerrado). */
    this.confirmHelp = null
    /** ¿Se guardan solas las partes que piden los miembros? (la parte, por sí sola, no da acceso a nada: ver recovery.js) */
    this.autoKeep = () => false
    this.verified = {} // marcas «verificado» de la persona (solo viven en la interfaz y se pasan al preparar y al refrescar)
    this.pending = new Map() // `${dueño}:${reparto}` -> petición de guardar sin contestar (en memoria: caduca y se reenvía)
    this.helpBucket = new Bucket(this.limits.HELP_RATE, this.limits.HELP_BURST, mono())
    this.bad = new Map() // dueño -> { n, at } mensajes inválidos seguidos
    this.helping = false
    this.data = this._load()
  }

  _load() {
    let d = null
    try { d = this.vault.readJson(this.file, 'recovery') } catch { d = null }
    const ok = d && d.v === 1
    return {
      v: 1,
      owner: ok && d.owner && typeof d.owner === 'object' ? d.owner : null,
      // el reparto anterior, mientras el nuevo no está listo (así nunca se queda la cuenta sin recuperación): solo hace falta saber a quién borrárselo
      old: ok && d.old && typeof d.old === 'object' && R.SET_RE.test(d.old.set) && Array.isArray(d.old.ids) ? { set: d.old.set, room: String(d.old.room || ''), ids: d.old.ids.filter((x) => HEX64.test(x)).slice(0, 8) } : null,
      autoAt: ok && Number.isFinite(d.autoAt) ? d.autoAt : 0, // la última vez que la preparó sola (para no hacerlo sin parar)
      pendingDel: ok && Array.isArray(d.pendingDel) ? d.pendingDel.filter((x) => x && HEX64.test(x.id) && R.SET_RE.test(x.set)).slice(0, 64) : [],
      adopted: ok && Array.isArray(d.adopted) ? d.adopted.filter((x) => R.SET_RE.test(x)).slice(0, 8) : [], // repartos de antes de recuperar la cuenta: sus amigos aún guardan una parte
      custody: ok && Array.isArray(d.custody) ? d.custody.filter((x) => x && HEX64.test(x.owner) && R.SET_RE.test(x.set)).slice(0, this.limits.MAX_ITEMS) : []
    }
  }

  _save() { this.vault.writeJson(this.file, this.data, 'recovery') }
  _changed() { this.emit('change') }

  // ───────────── DUEÑO ─────────────

  /** El reparto actual (sin secretos) para la interfaz, o null. */
  ownerView() {
    const o = this.data.owner
    if (!o) return null
    const okN = o.custodians.filter((c) => c.st === 'ok').length
    return {
      set: o.set, t: o.t, n: o.n, room: o.room, at: o.at, blobAt: o.blobAt,
      ready: o.custodians.every((c) => c.st === 'ok'),
      okN, usable: okN >= o.t, // con `t` partes entregadas ya se puede recuperar, aunque falten otros amigos por aceptar
      replacing: !!this.data.old, manual: !!o.manual,
      custodians: o.custodians.map((c) => ({ id: c.id, name: c.name, st: c.st, at: c.at, upToDate: c.at >= o.blobAt }))
    }
  }

  _fingerprint(verified = this.verified) {
    const p = backup.payloadOf({ identityDir: this.identityDir, rooms: this.getRooms(), vault: this.vault, verified, withAvatar: false })
    delete p.at
    return crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex')
  }

  _makeBlob(K, verified) {
    return backup.createBackup({ identityDir: this.identityDir, rooms: this.getRooms(), vault: this.vault, phrase: R.phraseOf(K), verified, withAvatar: false })
  }

  /**
   * Reparte la cuenta entre amigos conectados ahora mismo en la sala `room`.
   * @param {{room:string, custodians:string[], t?:number, verified?:object, replace?:'now'|'later', auto?:boolean}} o
   *   `replace`: 'now' (a mano) retira el reparto anterior antes de hacer el nuevo; 'later' (el automático) lo conserva hasta que el nuevo
   *   esté listo, para que la cuenta no se quede sin recuperación mientras los amigos aceptan.
   */
  async setup({ room, custodians, t, verified = {}, replace = 'now', auto = false }) {
    const node = this.getNode(room)
    if (!node || node._pending()) throw new R.RecoveryError('config', 'Esa sala no está disponible.')
    const ids = [...new Set(Array.isArray(custodians) ? custodians : [])]
    if (!ids.every((id) => typeof id === 'string' && HEX64.test(id) && id !== node.id)) throw new R.RecoveryError('config', 'Amigos no válidos.')
    const n = ids.length
    if (n < R.LIMITS.MIN_N || n > R.LIMITS.MAX_N) throw new R.RecoveryError('config', `Elige entre ${R.LIMITS.MIN_N} y ${R.LIMITS.MAX_N} amigos.`)
    const need = t === undefined ? Math.max(2, Math.min(n - 1, Math.ceil((n + 1) / 2))) : t
    for (const id of ids) if (!this._isMember(node, id)) throw new R.RecoveryError('config', `${this._name(node, id)} no es miembro de esta sala.`) // desconectados sí valen: reciben la petición al conectarse
    const prev = this.data.owner
    if (prev && replace === 'later' && prev.custodians.every((c) => c.st === 'ok')) { // el vigente funciona: se queda mientras el nuevo no esté listo
      this._retireOld() // …y uno aún más viejo que siguiera esperando ya no hace falta
      this.data.old = { set: prev.set, room: prev.room, ids: prev.custodians.map((c) => c.id).slice(0, 8) }
      this.data.owner = null
    } else {
      if (prev) this._dropOwner() // un reparto a medias o a mano: se retira ya (el viejo, si lo hay, se conserva en 'later')
      if (replace !== 'later') this._retireOld()
    }
    this._retireAdopted(node) // y los de antes de recuperar la cuenta, que no sabemos quiénes los guardan: se le dice a toda la sala
    const K = crypto.randomBytes(32)
    this.verified = verified
    const blob = this._makeBlob(K, verified)
    const set = R.makePackages({ owner: node.id, t: need, n, blob, K, now: this.now() })
    this.data.owner = {
      set: set.set, K: K.toString('hex'), t: need, n, room, at: set.at, blobAt: set.at, fp: this._fingerprint(verified), blob: blob.toString('base64'), manual: !auto, // lo que elige la persona a mano no lo toca el planificador
      custodians: ids.map((id, i) => ({ id, name: this._name(node, id), i: i + 1, st: 'wait', at: set.at, seen: this.now() })),
      packages: Object.fromEntries(set.packages.map((p) => [p.i, p])) // hasta que acepten: para poder reenviar la petición si no estaban
    }
    if (auto) this.data.autoAt = this.now()
    this._save()
    for (const c of this.data.owner.custodians) this._sendPut(node, c)
    this._changed()
    return this.ownerView()
  }

  /** A quienes llevan la cuenta (por su `seen`) se les marca «visto»: el planificador sustituye a quien lleva semanas sin aparecer. */
  touchSeen(ids) {
    const o = this.data.owner
    if (!o) return
    let dirty = false
    for (const c of o.custodians) if (ids.has(c.id) && !(this.now() - (c.seen || 0) < 3600_000)) { c.seen = this.now(); dirty = true }
    if (dirty) this._save()
  }

  /** Tras recuperar la cuenta en un equipo nuevo, el reparto de antes queda abandonado: la sala entera recibe «borra la parte de ese reparto» (solo la guardan unos pocos). */
  adopt(set) {
    if (!R.SET_RE.test(set) || this.data.adopted.includes(set)) return
    this.data.adopted = [...this.data.adopted, set].slice(-8)
    this._save()
  }

  _retireAdopted(node) {
    if (!this.data.adopted.length) return
    for (const p of node.peers.values()) for (const set of this.data.adopted) node.rcvSend(p.id, { k: 'del', set })
    this.data.adopted = []
    this._save()
  }

  /** ¿Es miembro de la sala (conectado o no)? */
  _isMember(node, id) {
    const S = node.gov
    if (S?.governed) return S.members.has(id) && !S.expelled.has(id)
    return node.store.names.has(id) || node.peers.has(id)
  }

  _sendPut(node, c) {
    const pkg = this.data.owner.packages?.[c.i]
    if (pkg) node.rcvSend(c.id, { k: 'put', pkg })
  }

  /** Si cambió algo de lo que lleva la copia (llaves de sala, nombre…), se hace una nueva y se reenvía a quienes la guardan. */
  refresh({ verified, force = false } = {}) {
    const o = this.data.owner
    if (!o) return false
    if (verified) this.verified = verified
    const fp = this._fingerprint(this.verified)
    if (fp === o.fp && !force) return false
    if (!force && this.now() - o.blobAt < this.limits.REFRESH_MIN_MS) return false
    const K = Buffer.from(o.K, 'hex')
    const blob = this._makeBlob(K, this.verified).toString('base64')
    o.fp = fp
    o.blobAt = this.now()
    o.blob = blob
    const node = this.getNode(o.room)
    for (const c of o.custodians) if (c.st === 'ok') this._sendUpd(node, c)
    this._save()
    this._changed()
    return true
  }

  _sendUpd(node, c) {
    const o = this.data.owner
    if (!node || !o?.blob) return
    node.rcvSend(c.id, { k: 'upd', set: o.set, blob: o.blob, at: o.blobAt }) // que la tiene se sabe cuando CONTESTA (uack): escribir en una conexión que se cae no es entregar
  }

  /** Quita el reparto vigente: los amigos borran su parte (si alguno no está conectado, se le dirá cuando vuelva). */
  _dropOwner() {
    const o = this.data.owner
    if (!o) return false
    const node = this.getNode(o.room)
    for (const c of o.custodians) {
      if (c.st === 'no') continue
      this.data.pendingDel.push({ id: c.id, set: o.set }) // se da por retirado cuando el amigo CONTESTA (dack); mientras, se reintenta al reconectar
      node?.rcvSend(c.id, { k: 'del', set: o.set })
    }
    this.data.pendingDel = this.data.pendingDel.slice(-64)
    this.data.owner = null
    this._save()
    return true
  }

  /** El reparto de antes (conservado mientras el nuevo se completaba) ya no hace falta: se les dice a esos amigos que lo borren. */
  _retireOld() {
    const old = this.data.old
    if (!old) return false
    const node = this.getNode(old.room)
    for (const id of old.ids) {
      this.data.pendingDel.push({ id, set: old.set })
      node?.rcvSend(id, { k: 'del', set: old.set })
    }
    this.data.pendingDel = this.data.pendingDel.slice(-64)
    this.data.old = null
    this._save()
    return true
  }

  /** Deja de usar la recuperación: los amigos borran su parte (si alguno no está conectado, se le dirá cuando vuelva). */
  async revoke() {
    const had = this._dropOwner()
    const hadOld = this._retireOld()
    if (!had && !hadOld) return false
    this._changed()
    return true
  }

  // ───────────── CUSTODIO ─────────────

  /** Lo que guardas de otros, sin secretos, y las peticiones pendientes. */
  custodyView() {
    return {
      items: this.data.custody.map((x) => ({ owner: x.owner, short: x.owner.slice(0, 8), ownerName: x.ownerName, set: x.set, t: x.t, n: x.n, at: x.at, blobAt: x.blobAt, room: x.room })),
      pending: [...this.pending.values()].map((p) => ({ owner: p.pkg.owner, short: p.pkg.owner.slice(0, 8), ownerName: p.ownerName, set: p.pkg.set, t: p.pkg.t, n: p.pkg.n, at: p.at }))
    }
  }

  _name(node, id) { return node?.store?.names.get(id)?.name || node?.peers?.get(id)?.name || 'Amigo ' + String(id).slice(0, 4) }

  /**
   * Un mensaje de recuperación de un miembro. `ctx` = { node, room }: la sala por la que llegó (quien manda es `peerId`, la clave de la conexión).
   */
  onMessage(ctx, peerId, d) {
    const m = R.cleanMsg(d)
    if (!m) return this._bad(peerId)
    switch (m.k) {
      case 'put': return this._onPut(ctx, peerId, m.pkg)
      case 'upd': return this._onUpd(ctx, peerId, m)
      case 'del': return this._onDel(ctx, peerId, m)
      case 'ack': return this._onAck(ctx, peerId, m)
      case 'uack': return this._onUack(peerId, m)
      case 'dack': return this._onDack(peerId, m)
    }
  }

  _bad(id) {
    const b = this.bad.get(id) || { n: 0, at: mono() }
    if (mono() - b.at > 60_000) { b.n = 0; b.at = mono() }
    b.n++
    this.bad.set(id, b)
    if (this.bad.size > 200) this.bad.clear()
  }

  _muted(id) { const b = this.bad.get(id); return !!b && b.n > this.limits.BAD_MSGS && mono() - b.at <= 60_000 }

  _onPut(ctx, peerId, pkg) {
    if (this._muted(peerId)) return
    if (pkg.owner !== peerId) return this._bad(peerId) // solo el dueño puede pedir que se guarde algo suyo: nadie «pone» una parte a nombre de otro
    const key = `${peerId}:${pkg.set}`
    if (this.data.custody.some((x) => x.owner === peerId && x.set === pkg.set)) return ctx.node.rcvSend(peerId, { k: 'ack', set: pkg.set, ok: true }) // ya la guardo (el dueño volvió a pedirlo)
    const mine = this.data.custody.filter((x) => x.owner === peerId).length + [...this.pending.values()].filter((p) => p.pkg.owner === peerId).length
    const total = this.data.custody.reduce((n, x) => n + x.blob.length, 0) + pkg.blob.length
    if (this.pending.has(key) || mine >= this.limits.MAX_PER_OWNER || this.pending.size >= this.limits.MAX_PENDING || this.data.custody.length >= this.limits.MAX_ITEMS || total > this.limits.MAX_TOTAL_B64) return
    this.pending.set(key, { pkg, node: ctx.node, room: ctx.room, ownerName: this._name(ctx.node, peerId), at: this.now() })
    const ownerName = this._name(ctx.node, peerId)
    let auto = false
    try { auto = this.autoKeep() === true } catch { auto = false }
    if (auto && this.accept(peerId, pkg.set)) return this.emit('kept', { owner: peerId, ownerName, set: pkg.set, t: pkg.t, n: pkg.n }) // se guarda sola (cifrada); `accept` ya avisa del cambio
    this.emit('offer', { owner: peerId, ownerName, set: pkg.set, t: pkg.t, n: pkg.n })
    this._changed()
  }

  _onUpd(ctx, peerId, m) {
    if (this._muted(peerId)) return
    const it = this.data.custody.find((x) => x.owner === peerId && x.set === m.set)
    if (!it) return this._bad(peerId)
    if (m.at > it.blobAt) { // una copia más vieja o igual se ignora
      const total = this.data.custody.reduce((n, x) => n + x.blob.length, 0) - it.blob.length + m.blob.length
      if (total > this.limits.MAX_TOTAL_B64) return
      it.blob = m.blob
      it.blobAt = m.at
      this._save()
      this._changed()
    }
    ctx.node.rcvSend(peerId, { k: 'uack', set: m.set, at: it.blobAt }) // «esta es la versión que guardo»
  }

  _onUack(peerId, m) {
    const o = this.data.owner
    const c = o && o.set === m.set ? o.custodians.find((x) => x.id === peerId) : null
    if (!c) return this._bad(peerId)
    const at = Math.min(m.at, o.blobAt) // nadie puede decir que tiene una versión que aún no existe
    if (at > c.at) { c.at = at; this._save(); this._changed() }
  }

  _onDack(peerId, m) {
    const before = this.data.pendingDel.length
    this.data.pendingDel = this.data.pendingDel.filter((x) => !(x.id === peerId && x.set === m.set))
    if (this.data.pendingDel.length !== before) this._save()
  }

  _onDel(ctx, peerId, m) {
    const before = this.data.custody.length
    this.data.custody = this.data.custody.filter((x) => !(x.owner === peerId && x.set === m.set)) // solo el dueño de esa parte la retira
    const key = `${peerId}:${m.set}`
    const had = this.pending.delete(key)
    if (this.data.custody.length !== before) this._save()
    if (this.data.custody.length !== before || had) { this.emit('removed', { owner: peerId, set: m.set }); this._changed() }
    ctx.node.rcvSend(peerId, { k: 'dack', set: m.set }) // «ya no guardo nada de ese reparto» (también si no lo tenía: es idempotente)
  }

  _onAck(ctx, peerId, m) {
    const o = this.data.owner
    const c = o && o.set === m.set ? o.custodians.find((x) => x.id === peerId) : null
    if (!c) return this._bad(peerId) // nadie que no sea uno de MIS amigos de este reparto puede contestar
    if (c.st !== 'wait') return
    c.st = m.ok ? 'ok' : 'no'
    if (c.st === 'ok') { delete o.packages?.[c.i]; if (c.at < o.blobAt) this._sendUpd(ctx.node, c) } // ya la tiene: se borra de aquí y se le manda la copia más nueva si la hay
    if (o.custodians.every((x) => x.st === 'ok')) {
      delete o.packages
      const replaced = this._retireOld() // el reparto nuevo ya está completo: el anterior se retira
      this.emit('ready', { replaced })
    }
    this._save()
    this._changed()
  }

  /** Aceptas guardar la parte de alguien. */
  accept(owner, set) {
    const p = this.pending.get(`${owner}:${set}`)
    if (!p) return false
    this.pending.delete(`${owner}:${set}`)
    this.data.custody.push({ owner, ownerName: p.ownerName, set, i: p.pkg.i, t: p.pkg.t, n: p.pkg.n, share: p.pkg.share, check: p.pkg.check, blob: p.pkg.blob, blobAt: p.pkg.at, at: this.now(), room: p.room })
    this._save()
    p.node.rcvSend(owner, { k: 'ack', set, ok: true })
    this._changed()
    return true
  }

  decline(owner, set) {
    const p = this.pending.get(`${owner}:${set}`)
    if (!p) return false
    this.pending.delete(`${owner}:${set}`)
    p.node.rcvSend(owner, { k: 'ack', set, ok: false })
    this._changed()
    return true
  }

  /** Dejas de guardar la parte de alguien (se borra de tu equipo). */
  forget(owner, set) {
    const before = this.data.custody.length
    this.data.custody = this.data.custody.filter((x) => !(x.owner === owner && x.set === set))
    if (this.data.custody.length === before) return false
    this._save()
    this._changed()
    return true
  }

  /** Una conexión nueva con un miembro: lo que quedó pendiente con él (peticiones, copias nuevas, retiradas) se le manda. */
  peerJoined(ctx, id) {
    const o = this.data.owner
    if (o && ctx.room === o.room) {
      const c = o.custodians.find((x) => x.id === id)
      if (c?.st === 'wait') this._sendPut(ctx.node, c)
      else if (c?.st === 'ok' && c.at < o.blobAt) this._sendUpd(ctx.node, c)
    }
    for (const x of this.data.pendingDel) if (x.id === id) ctx.node.rcvSend(id, { k: 'del', set: x.set }) // se quita de la lista cuando contesta (dack)
  }

  /** Caducidad de peticiones sin contestar. */
  sweep() {
    const t = this.now()
    for (const [k, p] of this.pending) if (t - p.at > this.limits.PENDING_TTL_MS) this.pending.delete(k)
  }

  /**
   * Entregar tu parte a alguien que recupera su cuenta desde un equipo nuevo — LA operación delicada. Pasos, todos obligatorios:
   * (1) el código de recuperación debe ser válido; (2) una confirmación del sistema (que exige haber comprobado por otro medio que es esa
   * persona); (3) se avisa a la sala; (4) se conecta DIRECTAMENTE con el equipo nuevo (solo él puede contestar) y se la entrega.
   * @param {{owner:string, set?:string, code:string, myName:string}} o
   */
  async help({ owner, set, code, myName = 'Alguien' }) {
    if (typeof this.confirmHelp !== 'function') throw new R.RecoveryError('config', 'No hay forma de pedirte confirmación: no se entrega nada.') // falla cerrado
    if (this.helping) throw new R.RecoveryError('config', 'Ya hay una ayuda en marcha: espera a que termine.')
    // «A ciegas»: quien ayuda dice A QUIÉN ayuda (no qué parte guarda: no se le enseña ninguna lista); sin `set`, la más nueva de esa persona
    const mine = this.data.custody.filter((x) => x.owner === owner && (set === undefined || set === null || x.set === set))
    const it = mine.sort((a, b) => (b.blobAt - a.blobAt) || (b.at - a.at))[0]
    if (!it) throw new R.RecoveryError('config', 'No puedo ayudar con esto: no tienes nada de la cuenta de esa persona.')
    set = it.set
    const pub = R.decodeCode(code) // lanza con un mensaje claro si hay un carácter mal copiado
    if (!this.helpBucket.take(1, mono())) throw new R.RecoveryError('config', 'Demasiados intentos seguidos: espera un rato.')
    const node = this.getNode(it.room)
    this.helping = true
    try {
      const verdict = await this.confirmHelp({ owner, short: owner.slice(0, 8), ownerName: it.ownerName, set, t: it.t, n: it.n, inRoom: !!node })
      if (verdict !== true) throw new R.RecoveryError('config', 'No has confirmado: no se entrega nada.')
      const via = node || this.getAnyNode() // sin la sala de esa persona (la dejaste) se puede ayudar igual con la red de cualquier otra, pero sin poder avisar en ella
      if (!via?.swarm?.dht) throw new R.RecoveryError('config', 'Ahora mismo no tienes ninguna sala conectada: abre Pchat con conexión y vuelve a intentarlo.')
      // Antes de entregar nada, se cuenta en la sala (donde está el dueño verdadero, si todavía tiene su equipo)
      try {
        const ch = node?.store.channels().find((c) => c.type === 'text')?.id
        if (ch) node.send(ch, `🔑 ${myName} está ayudando a ${it.ownerName} a recuperar su cuenta desde un equipo nuevo. Si ${it.ownerName} no lo ha pedido, que lo diga ya.`)
      } catch { /* el aviso es un extra: la sala puede estar en un estado raro, pero no impide ayudar a quien de verdad lo pide */ }
      const pkg = { v: 1, set, i: it.i, t: it.t, n: it.n, share: it.share, check: it.check, owner, blob: it.blob, at: it.blobAt }
      const res = await sendHelp(via.swarm.dht, pub, pkg, myName)
      this.emit('helped', { owner, ownerName: it.ownerName, done: res.done })
      return res
    } finally { this.helping = false }
  }
}

module.exports = { Recovery, LIMITS }
