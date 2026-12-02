'use strict'
// Cliente D-Bus MÍNIMO, sin dependencias: lo justo para hablar con el portal del escritorio (xdg-desktop-portal) desde Wayland.
// Se escribe a mano a propósito: las librerías de D-Bus para Node arrastran dependencias antiguas y sin mantenimiento, y esto va en el
// camino de lo más delicado de la aplicación (ceder el ratón y el teclado). Aquí solo hay:
//   · el bus de SESIÓN por socket de Unix (nada de red), con la autenticación EXTERNAL (el propio usuario);
//   · llamadas a métodos, respuestas, errores y señales, con los tipos que usa el portal (sin descriptores de archivo);
//   · límites: tamaño de mensaje, profundidad, número de llamadas pendientes y plazos.
// Formato de los mensajes: https://dbus.freedesktop.org/doc/dbus-specification.html#message-protocol-marshaling
const net = require('net')

const MAX_MSG = 4 * 1024 * 1024
const MAX_DEPTH = 32
const MAX_PENDING = 1024
const T_CALL = 1; const T_RETURN = 2; const T_ERROR = 3; const T_SIGNAL = 4
const F_PATH = 1; const F_IFACE = 2; const F_MEMBER = 3; const F_ERROR = 4; const F_REPLY = 5; const F_DEST = 6; const F_SENDER = 7; const F_SIG = 8; const F_FDS = 9

class DBusError extends Error {
  constructor(name, message) { super(message || name); this.name = 'DBusError'; this.dbusName = name }
}

/** Una variante de D-Bus: `{ sig: 'u', value: 1 }`. */
const V = (sig, value) => ({ sig, value })

// ───────────── Firmas ─────────────
const ALIGN = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, '(': 8, '{': 8, v: 1 }

/** Índice del final del tipo completo que empieza en `i` (la firma `sig` ya viene de nuestro código o de un mensaje validado). */
function typeEnd(sig, i = 0, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('firma demasiado profunda')
  const c = sig[i]
  if (c === undefined) throw new Error('firma incompleta')
  if (c === 'a') return typeEnd(sig, i + 1, depth + 1)
  if (c === '(') {
    let j = i + 1
    if (sig[j] === ')') throw new Error('estructura vacía')
    while (sig[j] !== ')') { if (j >= sig.length) throw new Error('firma sin cerrar'); j = typeEnd(sig, j, depth + 1) }
    return j + 1
  }
  if (c === '{') {
    const k = typeEnd(sig, i + 1, depth + 1)
    const v = typeEnd(sig, k, depth + 1)
    if (sig[v] !== '}') throw new Error('entrada de diccionario mal formada')
    return v + 1
  }
  if ('ybnqiuxtdsogv'.includes(c)) return i + 1
  throw new Error('tipo no admitido: ' + c)
}
/** Lista de tipos completos de una firma. */
function split(sig) { const out = []; for (let i = 0; i < sig.length;) { const e = typeEnd(sig, i); out.push(sig.slice(i, e)); i = e } return out }

// ───────────── Escritura ─────────────
class Writer {
  constructor(base = 0) { this.buf = Buffer.alloc(256); this.len = 0; this.base = base }
  get pos() { return this.base + this.len }
  _room(n) { if (this.len + n > this.buf.length) { const b = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n)); this.buf.copy(b, 0, 0, this.len); this.buf = b } }
  align(n) { const pad = (n - (this.pos % n)) % n; this._room(pad); this.buf.fill(0, this.len, this.len + pad); this.len += pad }
  byte(v) { this._room(1); this.buf[this.len++] = v & 0xff }
  u16(v) { this.align(2); this._room(2); this.buf.writeUInt16LE(v, this.len); this.len += 2 }
  i16(v) { this.align(2); this._room(2); this.buf.writeInt16LE(v, this.len); this.len += 2 }
  u32(v) { this.align(4); this._room(4); this.buf.writeUInt32LE(v >>> 0, this.len); this.len += 4 }
  i32(v) { this.align(4); this._room(4); this.buf.writeInt32LE(v | 0, this.len); this.len += 4 }
  u64(v) { this.align(8); this._room(8); this.buf.writeBigUInt64LE(BigInt(v), this.len); this.len += 8 }
  i64(v) { this.align(8); this._room(8); this.buf.writeBigInt64LE(BigInt(v), this.len); this.len += 8 }
  f64(v) { this.align(8); this._room(8); this.buf.writeDoubleLE(v, this.len); this.len += 8 }
  str(s) {
    if (typeof s !== 'string' || s.includes('\0')) throw new Error('cadena no válida')
    const b = Buffer.from(s, 'utf8')
    this.u32(b.length); this._room(b.length + 1); b.copy(this.buf, this.len); this.len += b.length; this.buf[this.len++] = 0
  }
  sig(s) { const b = Buffer.from(s, 'ascii'); if (b.length > 255) throw new Error('firma larga'); this.byte(b.length); this._room(b.length + 1); b.copy(this.buf, this.len); this.len += b.length; this.buf[this.len++] = 0 }
  /** Un valor de tipo `t` (un tipo completo). */
  value(t, v, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error('valor demasiado profundo')
    switch (t[0]) {
      case 'y': return this.byte(v)
      case 'b': return this.u32(v ? 1 : 0)
      case 'n': return this.i16(v)
      case 'q': return this.u16(v)
      case 'i': return this.i32(v)
      case 'u': return this.u32(v)
      case 'x': return this.i64(v)
      case 't': return this.u64(v)
      case 'd': return this.f64(v)
      case 's': case 'o': return this.str(v)
      case 'g': return this.sig(v)
      case 'v': { if (!v || typeof v.sig !== 'string') throw new Error('variante sin firma'); if (typeEnd(v.sig) !== v.sig.length) throw new Error('la variante lleva un solo tipo'); this.sig(v.sig); return this.value(v.sig, v.value, depth + 1) }
      case '(': {
        this.align(8)
        const inner = split(t.slice(1, -1))
        if (!Array.isArray(v) || v.length !== inner.length) throw new Error('estructura con otro número de campos')
        inner.forEach((it, k) => this.value(it, v[k], depth + 1))
        return
      }
      case 'a': {
        const el = t.slice(1)
        const entries = el[0] === '{' ? (v instanceof Map ? [...v] : Array.isArray(v) ? v : v && typeof v === 'object' ? Object.entries(v) : null) : v
        if (!Array.isArray(entries)) throw new Error('se esperaba una lista')
        this.u32(0)
        const lenAt = this.len - 4
        this.align(ALIGN[el[0]])
        const start = this.len
        for (const e of entries) this.value(el, e, depth + 1)
        this.buf.writeUInt32LE(this.len - start, lenAt)
        if (this.len - start > MAX_MSG) throw new Error('lista demasiado grande')
        return
      }
      case '{': {
        this.align(8)
        const k = typeEnd(t, 1)
        if (!Array.isArray(v) || v.length !== 2) throw new Error('entrada de diccionario no válida')
        this.value(t.slice(1, k), v[0], depth + 1)
        return this.value(t.slice(k, -1), v[1], depth + 1)
      }
    }
    throw new Error('tipo no admitido: ' + t)
  }
  bytes() { return this.buf.subarray(0, this.len) }
}

// ───────────── Lectura ─────────────
class Reader {
  constructor(buf, pos = 0) { this.buf = buf; this.pos = pos }
  _need(n) { if (n < 0 || this.pos + n > this.buf.length) throw new Error('mensaje truncado') }
  align(n) { const p = (n - (this.pos % n)) % n; this._need(p); this.pos += p }
  byte() { this._need(1); return this.buf[this.pos++] }
  u16() { this.align(2); this._need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v }
  i16() { this.align(2); this._need(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v }
  u32() { this.align(4); this._need(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v }
  i32() { this.align(4); this._need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v }
  u64() { this.align(8); this._need(8); const v = this.buf.readBigUInt64LE(this.pos); this.pos += 8; return v }
  i64() { this.align(8); this._need(8); const v = this.buf.readBigInt64LE(this.pos); this.pos += 8; return v }
  f64() { this.align(8); this._need(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v }
  str() {
    const n = this.u32(); this._need(n + 1)
    const s = this.buf.toString('utf8', this.pos, this.pos + n)
    if (this.buf[this.pos + n] !== 0) throw new Error('cadena sin terminar')
    this.pos += n + 1
    return s
  }
  sig() { const n = this.byte(); this._need(n + 1); const s = this.buf.toString('ascii', this.pos, this.pos + n); if (this.buf[this.pos + n] !== 0) throw new Error('firma sin terminar'); this.pos += n + 1; return s }
  value(t, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error('valor demasiado profundo')
    switch (t[0]) {
      case 'y': return this.byte()
      case 'b': { const v = this.u32(); if (v > 1) throw new Error('booleano no válido'); return v === 1 }
      case 'n': return this.i16()
      case 'q': return this.u16()
      case 'i': return this.i32()
      case 'u': return this.u32()
      case 'x': return this.i64()
      case 't': return this.u64()
      case 'd': return this.f64()
      case 's': case 'o': return this.str()
      case 'g': return this.sig()
      case 'v': { const s = this.sig(); if (typeEnd(s) !== s.length) throw new Error('variante con varios tipos'); return { sig: s, value: this.value(s, depth + 1) } }
      case '(': { this.align(8); return split(t.slice(1, -1)).map((it) => this.value(it, depth + 1)) }
      case 'a': {
        const el = t.slice(1)
        const n = this.u32()
        if (n > MAX_MSG) throw new Error('lista demasiado grande')
        this.align(ALIGN[el[0]])
        const end = this.pos + n
        this._need(n)
        const dict = el[0] === '{' && 'so'.includes(el[1])
        const out = dict ? Object.create(null) : []
        while (this.pos < end) {
          const e = this.value(el, depth + 1)
          if (dict) { if (e[0] === '__proto__') continue; out[e[0]] = e[1] } else out.push(e)
        }
        if (this.pos !== end) throw new Error('lista mal formada')
        return out
      }
      case '{': { this.align(8); const k = typeEnd(t, 1); return [this.value(t.slice(1, k), depth + 1), this.value(t.slice(k, -1), depth + 1)] }
    }
    throw new Error('tipo no admitido: ' + t)
  }
  values(sig) { return split(sig).map((t) => this.value(t)) }
}

// ───────────── Mensajes ─────────────
/** @returns {Buffer} */
function buildMessage({ type, flags = 0, serial, path, iface, member, dest, errorName, replySerial, signature = '', body = [] }) {
  const bw = new Writer(0)
  const types = split(signature)
  if (types.length !== body.length) throw new Error('el cuerpo no encaja con la firma')
  types.forEach((t, i) => bw.value(t, body[i]))
  const b = bw.bytes()
  const w = new Writer(0)
  w.byte(0x6c); w.byte(type); w.byte(flags); w.byte(1); w.u32(b.length); w.u32(serial)
  w.u32(0)
  const lenAt = w.len - 4
  w.align(8)
  const start = w.len
  const field = (code, sig, v) => { w.align(8); w.byte(code); w.sig(sig); w.value(sig, v) }
  if (path !== undefined) field(F_PATH, 'o', path)
  if (iface !== undefined) field(F_IFACE, 's', iface)
  if (member !== undefined) field(F_MEMBER, 's', member)
  if (errorName !== undefined) field(F_ERROR, 's', errorName)
  if (replySerial !== undefined) field(F_REPLY, 'u', replySerial)
  if (dest !== undefined) field(F_DEST, 's', dest)
  if (signature) field(F_SIG, 'g', signature)
  w.buf.writeUInt32LE(w.len - start, lenAt)
  w.align(8)
  const head = w.bytes()
  return Buffer.concat([head, b])
}

/** Descompone un mensaje completo (todo el búfer). */
function parseMessage(buf) {
  if (buf.length < 16) throw new Error('mensaje corto')
  if (buf[0] !== 0x6c) throw new Error('solo se admite el orden de bytes pequeño primero')
  if (buf[3] !== 1) throw new Error('versión del protocolo desconocida')
  const m = { type: buf[1], flags: buf[2], serial: buf.readUInt32LE(8) }
  const bodyLen = buf.readUInt32LE(4)
  const fieldsLen = buf.readUInt32LE(12)
  const r = new Reader(buf, 16)
  const end = 16 + fieldsLen
  if (end > buf.length) throw new Error('cabecera truncada')
  while (r.pos < end) {
    r.align(8)
    if (r.pos >= end) break
    const code = r.byte()
    const s = r.sig()
    if (typeEnd(s) !== s.length) throw new Error('campo de cabecera no válido')
    const v = r.value(s)
    if (code === F_PATH) m.path = v
    else if (code === F_IFACE) m.iface = v
    else if (code === F_MEMBER) m.member = v
    else if (code === F_ERROR) m.errorName = v
    else if (code === F_REPLY) m.replySerial = v
    else if (code === F_DEST) m.dest = v
    else if (code === F_SENDER) m.sender = v
    else if (code === F_SIG) m.signature = v
    else if (code === F_FDS) m.fds = v
  }
  if (r.pos !== end) throw new Error('cabecera mal formada')
  const bodyStart = (end + 7) & ~7
  if (bodyStart + bodyLen !== buf.length) throw new Error('longitud del mensaje incoherente')
  m.signature = m.signature || ''
  const br = new Reader(buf, bodyStart)
  m.body = m.signature ? br.values(m.signature) : []
  if (br.pos !== buf.length) throw new Error('cuerpo con datos de más')
  return m
}

// ───────────── Conexión ─────────────
/** Direcciones de socket de Unix de una dirección de D-Bus (`unix:path=…`, `unix:abstract=…`; varias separadas por «;»). */
function socketPaths(address) {
  const out = []
  for (const part of String(address || '').split(';')) {
    if (!part.startsWith('unix:')) continue
    const kv = Object.fromEntries(part.slice(5).split(',').map((p) => { const i = p.indexOf('='); return i < 0 ? [p, ''] : [p.slice(0, i), decodeURIComponent(p.slice(i + 1))] }))
    if (kv.path) out.push(kv.path)
    else if (kv.abstract) out.push('\0' + kv.abstract)
  }
  return out
}

class DBus {
  constructor(sock) {
    this.sock = sock
    this.inbuf = Buffer.alloc(0)
    this.serial = 1
    this.pending = new Map()
    this.handlers = new Set()
    this.closed = false
    this.name = null
    this.error = null
    sock.on('data', (c) => this._data(c))
    sock.on('close', () => this._lost(new Error('se cortó la conexión con D-Bus')))
    sock.on('error', (e) => this._lost(e))
  }

  /** Conecta con el bus de sesión y hace «Hello». Lanza si algo falla o tarda más de `timeoutMs`. */
  static async connect({ address = process.env.DBUS_SESSION_BUS_ADDRESS, timeoutMs = 4000 } = {}) {
    const paths = socketPaths(address)
    if (!paths.length) throw new Error('no hay bus de sesión de D-Bus (DBUS_SESSION_BUS_ADDRESS)')
    let lastErr = null
    for (const p of paths) {
      try { return await DBus._connectOne(p, timeoutMs) } catch (e) { lastErr = e }
    }
    throw lastErr
  }

  static _connectOne(path, timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ path })
      let done = false
      let acc = Buffer.alloc(0)
      const fail = (e) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy() } catch {} reject(e instanceof Error ? e : new Error(String(e))) }
      const timer = setTimeout(() => fail(new Error('D-Bus no responde')), timeoutMs)
      sock.once('error', fail)
      sock.once('close', () => fail(new Error('D-Bus cerró la conexión')))
      sock.once('connect', () => {
        const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '0'
        sock.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${Buffer.from(uid).toString('hex')}\r\n`)]))
      })
      const onAuth = (chunk) => {
        acc = Buffer.concat([acc, chunk])
        if (acc.length > 4096) return fail(new Error('respuesta de autenticación enorme'))
        const nl = acc.indexOf('\r\n')
        if (nl < 0) return
        const line = acc.toString('ascii', 0, nl)
        if (!line.startsWith('OK ')) return fail(new Error('D-Bus rechazó la autenticación: ' + line.slice(0, 40)))
        sock.off('data', onAuth)
        sock.removeAllListeners('error'); sock.removeAllListeners('close')
        const rest = acc.subarray(nl + 2)
        sock.write('BEGIN\r\n')
        const bus = new DBus(sock)
        if (rest.length) bus._data(rest)
        bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'Hello', timeoutMs })
          .then((r) => { if (done) return bus.close(); done = true; clearTimeout(timer); bus.name = r.body[0]; resolve(bus) }, (e) => { bus.close(); fail(e) })
      }
      sock.on('data', onAuth)
    })
  }

  _data(chunk) {
    this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, chunk]) : chunk
    try {
      for (;;) {
        if (this.inbuf.length < 16) return
        if (this.inbuf[0] !== 0x6c) throw new Error('orden de bytes no admitido')
        const bodyLen = this.inbuf.readUInt32LE(4)
        const fieldsLen = this.inbuf.readUInt32LE(12)
        const total = ((16 + fieldsLen + 7) & ~7) + bodyLen
        if (total > MAX_MSG) throw new Error('mensaje demasiado grande')
        if (this.inbuf.length < total) return
        const msg = parseMessage(this.inbuf.subarray(0, total))
        this.inbuf = this.inbuf.subarray(total)
        this._dispatch(msg)
      }
    } catch (e) { this._lost(e) }
  }

  _dispatch(m) {
    if (m.type === T_RETURN || m.type === T_ERROR) {
      const p = this.pending.get(m.replySerial)
      if (!p) return
      this.pending.delete(m.replySerial)
      clearTimeout(p.timer)
      if (m.type === T_RETURN) p.resolve({ signature: m.signature, body: m.body })
      else p.reject(new DBusError(m.errorName || 'org.freedesktop.DBus.Error.Failed', typeof m.body[0] === 'string' ? m.body[0] : undefined))
    } else if (m.type === T_SIGNAL) {
      for (const h of [...this.handlers]) { try { h(m) } catch {} }
    } else if (m.type === T_CALL && !(m.flags & 1)) {
      // Nadie nos llama a nosotros: se contesta «no existe» para que el otro lado no se quede esperando
      try { this._write(buildMessage({ type: T_ERROR, serial: this.serial++, dest: m.sender, errorName: 'org.freedesktop.DBus.Error.UnknownMethod', replySerial: m.serial, signature: 's', body: ['no soportado'] })) } catch {}
    }
  }

  _write(buf) {
    if (this.closed) throw this.error || new Error('D-Bus cerrado')
    this.sock.write(buf)
  }

  /**
   * Llama a un método y espera la respuesta. `body` lleva un valor por cada tipo de `signature`.
   * @returns {Promise<{signature:string, body:any[]}>}
   */
  call({ destination, path, iface, member, signature = '', body = [], timeoutMs = 5000 }) {
    return new Promise((resolve, reject) => {
      try {
        if (this.closed) throw this.error || new Error('D-Bus cerrado')
        if (this.pending.size >= MAX_PENDING) throw new Error('demasiadas llamadas a D-Bus sin respuesta')
        const serial = this.serial++
        const msg = buildMessage({ type: T_CALL, serial, path, iface, member, dest: destination, signature, body })
        const timer = setTimeout(() => { this.pending.delete(serial); reject(new Error(`D-Bus no contestó a ${member}`)) }, timeoutMs)
        this.pending.set(serial, { resolve, reject, timer })
        this.sock.write(msg)
      } catch (e) { reject(e) }
    })
  }

  /** Recibe todas las señales que lleguen (hay que pedirlas antes con `addMatch`). Devuelve la función para dejar de recibir. */
  onSignal(fn) { this.handlers.add(fn); return () => this.handlers.delete(fn) }

  addMatch(rule) {
    return this.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'AddMatch', signature: 's', body: [rule] })
  }

  _lost(e) {
    if (this.closed) return
    this.closed = true
    this.error = e instanceof Error ? e : new Error(String(e))
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(this.error) }
    this.pending.clear()
    try { this.sock.destroy() } catch {}
    for (const h of [...this.handlers]) { try { h({ type: 0, member: 'Disconnected', error: this.error }) } catch {} }
  }

  close() { this._lost(new Error('cerrado')) }
  /** Cierra DESPUÉS de enviar lo que quede en cola (para que llegue un «Close» último). */
  end() { if (this.closed) return; this.closed = true; for (const [, p] of this.pending) clearTimeout(p.timer); this.pending.clear(); try { this.sock.end() } catch {} }
}

module.exports = { DBus, DBusError, V, Writer, Reader, buildMessage, parseMessage, split, typeEnd, socketPaths }
