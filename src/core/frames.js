'use strict'
// Tramas sobre el stream cifrado de Hyperswarm:  [u32 len][u8 kind][payload]
//   kind 0 = JSON, kind 1 = trozo binario de un adjunto, kind 2 = datagrama UDP del túnel de voz/vídeo,
//   kind 3 = trozo de un envío directo (desplazamiento de 64 bits: archivos de más de 4 GB),
//   kind 4 = datos de un puerto compartido (portproto.js): [bandera u8: 1 = lo manda el cliente][canal u32][datos].
const { LIMITS } = require('./constants')

const KIND_JSON = 0
const KIND_BLOB = 1
const KIND_UDP = 2
const KIND_XFER = 3
const KIND_PORT = 4
const PORT_HEADER = 1 + 4
const XFER_HEADER = 64 + 8 // id hex ascii + desplazamiento (u64)
const BLOB_HEADER = 64 + 4 + 4 // hash hex ascii + offset + total

function frame(kind, body) {
  const out = Buffer.allocUnsafe(5 + body.length)
  out.writeUInt32BE(body.length + 1, 0)
  out[4] = kind
  body.copy(out, 5)
  return out
}

function encodeJSON(obj) {
  return frame(KIND_JSON, Buffer.from(JSON.stringify(obj)))
}

function encodeBlob(hash, offset, total, data) {
  const head = Buffer.allocUnsafe(BLOB_HEADER)
  head.write(hash, 0, 64, 'ascii')
  head.writeUInt32BE(offset, 64)
  head.writeUInt32BE(total, 68)
  return frame(KIND_BLOB, Buffer.concat([head, data]))
}

/** Un trozo de un envío directo (no se guarda en la sala). `offset` hasta 2^53. */
function encodeXfer(id, offset, data) {
  const head = Buffer.allocUnsafe(XFER_HEADER)
  head.write(id, 0, 64, 'ascii')
  head.writeBigUInt64BE(BigInt(offset), 64)
  return frame(KIND_XFER, Buffer.concat([head, data]))
}

function encodeDatagram(data) {
  return frame(KIND_UDP, data)
}

/** Datos de un puerto compartido. `fromClient`: true si los manda quien usa el puerto (hacia el anfitrión). */
function encodePort(fromClient, chan, data) {
  const head = Buffer.allocUnsafe(PORT_HEADER)
  head[0] = fromClient ? 1 : 0
  head.writeUInt32BE(chan >>> 0, 1)
  return frame(KIND_PORT, Buffer.concat([head, data]))
}

class Decoder {
  constructor(onJSON, onBlob, onError, onDatagram = null, onXfer = null, onPort = null) {
    this.onDatagram = onDatagram
    this.onXfer = onXfer
    this.onPort = onPort
    this.parts = [] // lo recibido y aún sin procesar, en trozos: se junta UNA vez cuando la trama está completa (juntar en cada trozo era cuadrático)
    this.size = 0
    this.onJSON = onJSON
    this.onBlob = onBlob
    this.onError = onError
  }

  push(chunk) {
    if (!chunk.length) return
    this.parts.push(chunk)
    this.size += chunk.length
    while (this.size >= 5) {
      if (this.parts[0].length < 5) this._join() // la cabecera partida entre trozos
      const len = this.parts[0].readUInt32BE(0)
      if (len < 1 || len > LIMITS.frame) return this.onError(new Error('trama inválida'))
      if (this.size < 4 + len) break // falta parte de la trama: se espera sin copiar nada
      if (this.parts[0].length < 4 + len) this._join() // la trama está completa pero repartida: se junta una sola vez
      const buf = this.parts[0]
      const kind = buf[4]
      const body = buf.subarray(5, 4 + len)
      const rest = buf.subarray(4 + len)
      this.parts = [...(rest.length ? [rest] : []), ...this.parts.slice(1)]
      this.size -= 4 + len
      try {
        if (kind === KIND_JSON) this.onJSON(JSON.parse(body.toString('utf8')))
        else if (kind === KIND_UDP) this.onDatagram?.(Buffer.from(body))
        else if (kind === KIND_PORT && body.length > PORT_HEADER && (body[0] & 0xfe) === 0) this.onPort?.(body[0] === 1, body.readUInt32BE(1), Buffer.from(body.subarray(PORT_HEADER)))
        else if (kind === KIND_XFER && body.length > XFER_HEADER) this.onXfer?.(body.toString('ascii', 0, 64), Number(body.readBigUInt64BE(64)), body.subarray(XFER_HEADER))
        else if (kind === KIND_BLOB && body.length >= BLOB_HEADER) {
          this.onBlob(
            body.toString('ascii', 0, 64),
            body.readUInt32BE(64),
            body.readUInt32BE(68),
            body.subarray(BLOB_HEADER)
          )
        }
      } catch (err) {
        return this.onError(err)
      }
    }
  }

  _join() {
    this.parts = [this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size)]
  }
}

module.exports = { encodeJSON, encodeBlob, encodeXfer, encodeDatagram, encodePort, Decoder }
