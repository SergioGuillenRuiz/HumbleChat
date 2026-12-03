'use strict'
// Envío directo de archivos grandes. Lo que no cabe en un adjunto normal (más de LIMITS.blob) no pasa por la sala ni se guarda en el
// historial: quien lo envía se lo OFRECE a quien elija y quien acepta lo recibe directamente, de equipo a equipo, en su carpeta de
// descargas. En la sala solo queda un mensaje corto («Ana envía «x.mp4» (1,2 GB) a Beto y Carla»).
//
// Mensajes de control (JSON por la conexión con cada amigo, no se guardan):
//   xo {id,name,size}   oferta                    xa {id}  acepto            xn {id}  no lo quiero
//   xc {id}             cancelo (cualquiera)      xe {id,sha}  fin: sha256 de todo lo enviado
//   xd {id,ok}          recibido (y comprobado) o no
// Los datos viajan en tramas binarias de tipo 3 (desplazamiento de 64 bits). Se comprueba el tamaño y el sha256 al terminar.
const fs = require('fs')
const { stripBidi } = require('./bidi')
const { markFromInternet } = require('./motw')
const path = require('path')
const crypto = require('crypto')
const { encodeXfer } = require('./frames')
const { LIMITS } = require('./constants')

const HEX64 = /^[0-9a-f]{64}$/
const MAX_PENDING = 5 // ofertas sin responder por persona
const OFFER_TTL = 5 * 60 * 1000
const MIN_FREE = 200 * 1024 * 1024 // espacio libre que debe quedar tras guardarlo

// Igual que en la interfaz (múltiplos de 1024, como lo cuentan los sistemas): el aviso de la sala y el cuadro de envío dicen lo mismo
const fmtBytes = (n) => (n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB')

/** Un nombre de archivo seguro (sin rutas ni caracteres de control, que Windows acepte, no vacío). */
function safeName(name) {
  let n = path.basename(stripBidi(name || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120)
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n
  return n || 'archivo'
}

/** `name`, o `name (1).ext`, `name (2).ext`… si ya existe en la carpeta. */
function uniquePath(dir, name) {
  const ext = path.extname(name)
  const base = name.slice(0, name.length - ext.length)
  let p = path.join(dir, name)
  for (let i = 1; fs.existsSync(p) || fs.existsSync(p + '.part'); i++) p = path.join(dir, `${base} (${i})${ext}`)
  return p
}

class Transfers {
  constructor(node) {
    this.node = node
    this.dir = () => null // carpeta de descargas (la pone la aplicación)
    this.out = new Map() // id -> { name, size, path, targets: Map(peerId -> {state, sent}) }
    this.in = new Map() // id -> { from, name, size, state, got, hasher, fd, tmp, dest }
  }

  has(id) { return this.out.has(id) || this.in.has(id) }

  _emit(ev) { this.node.emit('xfer', ev) }

  // ───────────── quien envía ─────────────

  /**
   * Ofrece un archivo a `to` (ids de amigos conectados). Devuelve { id, name, size, to }.
   * @param {string[]} to
   * @param {string} file ruta del archivo en este equipo
   */
  offer(to, file) {
    let st
    try { st = fs.statSync(file) } catch { throw new Error('No se puede leer ese archivo.') }
    if (!st.isFile() || st.size < 1) throw new Error('Eso no es un archivo (o está vacío).')
    const targets = [...new Set(to)].filter((id) => HEX64.test(id) && id !== this.node.id && this.node.peers.has(id))
    if (!targets.length) throw new Error('No hay nadie conectado a quien ofrecérselo ahora mismo.')
    const id = crypto.randomBytes(32).toString('hex')
    const name = safeName(path.basename(file))
    const rec = { id, name, size: st.size, path: file, targets: new Map(), created: Date.now() }
    this.out.set(id, rec)
    for (const peerId of targets) {
      rec.targets.set(peerId, { state: 'offered', sent: 0 })
      this.node.peers.get(peerId).send({ t: 'xo', id, name, size: st.size })
      this._emit({ kind: 'out', id, peer: peerId, name, size: st.size, state: 'offered', sent: 0 })
    }
    rec.timer = setTimeout(() => this._expire(id), OFFER_TTL)
    rec.timer.unref?.()
    return { id, name, size: st.size, to: targets }
  }

  _expire(id) {
    const rec = this.out.get(id)
    if (!rec) return
    for (const [peerId, t] of rec.targets) if (t.state === 'offered') { t.state = 'expired'; this._emit({ kind: 'out', id, peer: peerId, name: rec.name, size: rec.size, state: 'expired', sent: 0 }) }
    this._maybeDone(id)
  }

  _maybeDone(id) {
    const rec = this.out.get(id)
    if (rec && [...rec.targets.values()].every((t) => !['offered', 'sending'].includes(t.state))) { clearTimeout(rec.timer); this.out.delete(id) }
  }

  async _send(rec, peerId) {
    const t = rec.targets.get(peerId)
    const peer = this.node.peers.get(peerId)
    if (!t || !peer) return
    t.state = 'sending'
    const hasher = crypto.createHash('sha256')
    let sent = 0
    let last = 0
    const fail = (state, why) => { t.state = state; this._emit({ kind: 'out', id: rec.id, peer: peerId, name: rec.name, size: rec.size, state, sent, ...(why ? { why } : {}) }); this._maybeDone(rec.id) }
    try {
      for await (const chunk of fs.createReadStream(rec.path, { highWaterMark: LIMITS.blobChunk })) {
        if (t.state !== 'sending' || peer.closed) return fail(t.state === 'sending' ? 'failed' : t.state, 'Se interrumpió.')
        hasher.update(chunk)
        await peer.write(encodeXfer(rec.id, sent, chunk))
        sent += chunk.length
        t.sent = sent
        if (Date.now() - last > 250) { last = Date.now(); this._emit({ kind: 'out', id: rec.id, peer: peerId, name: rec.name, size: rec.size, state: 'sending', sent }) }
      }
      if (t.state !== 'sending' || peer.closed) return fail(t.state === 'sending' ? 'failed' : t.state, 'Se interrumpió.')
      if (sent !== rec.size) return fail('failed', 'El archivo cambió mientras se enviaba.')
      peer.send({ t: 'xe', id: rec.id, sha: hasher.digest('hex') })
      t.state = 'finishing'
      this._emit({ kind: 'out', id: rec.id, peer: peerId, name: rec.name, size: rec.size, state: 'finishing', sent })
    } catch { fail('failed', 'No se pudo leer el archivo.') }
  }

  // ───────────── quien recibe ─────────────

  /** Acepta una oferta: el archivo se guardará directamente en la carpeta de descargas. */
  accept(id) {
    const r = this.in.get(id)
    if (!r || r.state !== 'pending') return false
    const peer = this.node.peers.get(r.from)
    const dir = this.dir()
    if (!peer || !dir) return this._failIn(id, 'No se puede recibir ahora.')
    try {
      fs.mkdirSync(dir, { recursive: true })
      const st = fs.statfsSync(dir)
      if (st.bavail * st.bsize < r.size + MIN_FREE) return this._failIn(id, 'No hay espacio libre suficiente en el disco para guardarlo.')
      r.dest = uniquePath(dir, r.name)
      r.tmp = r.dest + '.part'
      r.fd = fs.openSync(r.tmp, 'w', 0o644)
    } catch { return this._failIn(id, 'No se pudo crear el archivo en la carpeta de descargas.') }
    r.state = 'receiving'
    r.hasher = crypto.createHash('sha256')
    r.got = 0
    peer.send({ t: 'xa', id })
    this._emit({ kind: 'in', id, peer: r.from, name: r.name, size: r.size, state: 'receiving', got: 0 })
    return true
  }

  reject(id) {
    const r = this.in.get(id)
    if (!r || r.state !== 'pending') return false
    this.node.peers.get(r.from)?.send({ t: 'xn', id })
    this.in.delete(id)
    return true
  }

  /** Cancela un envío o una recepción en curso (o una oferta). */
  cancel(id) {
    const o = this.out.get(id)
    if (o) {
      for (const [peerId, t] of o.targets) {
        if (['offered', 'sending', 'finishing'].includes(t.state)) { this.node.peers.get(peerId)?.send({ t: 'xc', id }); t.state = 'cancelled'; this._emit({ kind: 'out', id, peer: peerId, name: o.name, size: o.size, state: 'cancelled', sent: t.sent || 0 }) }
      }
      this._maybeDone(id)
      return true
    }
    const r = this.in.get(id)
    if (r) {
      this.node.peers.get(r.from)?.send({ t: 'xc', id })
      this._cleanup(id)
      this._emit({ kind: 'in', id, peer: r.from, name: r.name, size: r.size, state: 'cancelled', got: r.got || 0 })
      return true
    }
    return false
  }

  _cleanup(id) {
    const r = this.in.get(id)
    if (!r) return
    try { if (r.fd !== undefined) fs.closeSync(r.fd) } catch {}
    if (r.tmp) try { fs.rmSync(r.tmp, { force: true }) } catch {}
    this.in.delete(id)
  }

  _failIn(id, why) {
    const r = this.in.get(id)
    if (!r) return false
    this.node.peers.get(r.from)?.send({ t: 'xd', id, ok: false })
    this._cleanup(id)
    this._emit({ kind: 'in', id, peer: r.from, name: r.name, size: r.size, state: 'failed', got: r.got || 0, why })
    return false
  }

  onData(peer, id, offset, data) {
    const r = this.in.get(id)
    if (!r || r.from !== peer.id || r.state !== 'receiving' || peer.limited) return
    if (offset !== r.got || r.got + data.length > r.size) return void this._failIn(id, 'Llegaron datos que no cuadran.')
    try { fs.writeSync(r.fd, data) } catch { return void this._failIn(id, 'No se pudo escribir en el disco (¿está lleno?).') }
    r.hasher.update(data)
    r.got += data.length
    const now = Date.now()
    if (now - (r.last || 0) > 250) { r.last = now; this._emit({ kind: 'in', id, peer: r.from, name: r.name, size: r.size, state: 'receiving', got: r.got }) }
  }

  // ───────────── mensajes de control ─────────────

  onMessage(peer, m) {
    if (typeof m.id !== 'string' || !HEX64.test(m.id) || peer.limited) return
    switch (m.t) {
      case 'xo': { // me ofrecen un archivo
        if (this.in.has(m.id) || !Number.isInteger(m.size) || m.size < 1 || m.size > 2 ** 50) return
        const pending = [...this.in.values()].filter((r) => r.from === peer.id && r.state === 'pending').length
        if (pending >= MAX_PENDING) return
        const r = { from: peer.id, name: safeName(m.name), size: m.size, state: 'pending', got: 0 }
        this.in.set(m.id, r)
        r.timer = setTimeout(() => { if (this.in.get(m.id)?.state === 'pending') this.in.delete(m.id) }, OFFER_TTL)
        r.timer.unref?.()
        this._emit({ kind: 'offer', id: m.id, peer: peer.id, name: r.name, size: r.size })
        return
      }
      case 'xa': { // aceptan lo que ofrecí
        const o = this.out.get(m.id)
        const t = o?.targets.get(peer.id)
        if (t?.state === 'offered') this._send(o, peer.id)
        return
      }
      case 'xn': {
        const o = this.out.get(m.id)
        const t = o?.targets.get(peer.id)
        if (t?.state === 'offered') { t.state = 'refused'; this._emit({ kind: 'out', id: m.id, peer: peer.id, name: o.name, size: o.size, state: 'refused', sent: 0 }); this._maybeDone(m.id) }
        return
      }
      case 'xc': { // cancela el otro lado
        const o = this.out.get(m.id)
        const t = o?.targets.get(peer.id)
        if (t && ['offered', 'sending', 'finishing'].includes(t.state)) { t.state = 'cancelled'; this._emit({ kind: 'out', id: m.id, peer: peer.id, name: o.name, size: o.size, state: 'cancelled', sent: t.sent || 0 }); this._maybeDone(m.id) }
        const r = this.in.get(m.id)
        if (r && r.from === peer.id) { this._cleanup(m.id); this._emit({ kind: 'in', id: m.id, peer: peer.id, name: r.name, size: r.size, state: 'cancelled', got: r.got || 0 }) }
        return
      }
      case 'xe': { // fin: comprobar tamaño y sha256
        const r = this.in.get(m.id)
        if (!r || r.from !== peer.id || r.state !== 'receiving') return
        if (r.got !== r.size || typeof m.sha !== 'string' || r.hasher.digest('hex') !== m.sha) return void this._failIn(m.id, 'El archivo llegó dañado o incompleto; se ha descartado.')
        try { fs.closeSync(r.fd); r.fd = undefined; fs.renameSync(r.tmp, r.dest) } catch { return void this._failIn(m.id, 'No se pudo guardar el archivo.') }
        markFromInternet(r.dest) // Windows: que el sistema avise antes de abrir lo que llega de otra persona
        peer.send({ t: 'xd', id: m.id, ok: true })
        this.in.delete(m.id)
        this._emit({ kind: 'in', id: m.id, peer: peer.id, name: r.name, size: r.size, state: 'done', got: r.size, path: r.dest })
        return
      }
      case 'xd': { // el otro confirma que lo recibió bien (o no)
        const o = this.out.get(m.id)
        const t = o?.targets.get(peer.id)
        if (!t || t.state !== 'finishing') return
        t.state = m.ok ? 'done' : 'failed'
        this._emit({ kind: 'out', id: m.id, peer: peer.id, name: o.name, size: o.size, state: t.state, sent: o.size, ...(m.ok ? {} : { why: 'Le llegó dañado.' }) })
        this._maybeDone(m.id)
      }
    }
  }

  /** Se cayó la conexión con alguien: lo que iba con él se interrumpe y se limpia. */
  peerGone(peerId) {
    for (const [id, r] of [...this.in]) if (r.from === peerId) {
      const was = r.state
      this._cleanup(id)
      if (was === 'receiving') this._emit({ kind: 'in', id, peer: peerId, name: r.name, size: r.size, state: 'failed', got: r.got || 0, why: 'Se perdió la conexión.' })
    }
    for (const [id, o] of [...this.out]) {
      const t = o.targets.get(peerId)
      if (t && ['offered', 'sending', 'finishing'].includes(t.state)) { t.state = 'failed'; this._emit({ kind: 'out', id, peer: peerId, name: o.name, size: o.size, state: 'failed', sent: t.sent || 0, why: 'Se perdió la conexión.' }); this._maybeDone(id) }
    }
  }

  stop() {
    for (const id of [...this.in.keys()]) this._cleanup(id)
    for (const o of this.out.values()) clearTimeout(o.timer)
    this.out.clear()
  }
}

module.exports = { Transfers, safeName, uniquePath, fmtBytes }
