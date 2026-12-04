'use strict'
// Cifrado de mensajes directos: caja X25519 derivada de las claves Ed25519 de ambos (la misma que ya firma los eventos).
// Solo el emisor y el destinatario pueden leerlo; el resto del grupo replica el mensaje pero ve únicamente datos opacos.
const sodium = require('sodium-native')

const NONCE = sodium.crypto_box_NONCEBYTES
const MAC = sodium.crypto_box_MACBYTES

// Relleno: el tamaño de lo que se replica no debe decir cuánto se escribió. El texto se alarga con espacios (JSON los ignora, así que `open` no cambia
// y una versión anterior también lo lee) hasta el siguiente tramo; por encima del último se queda del tamaño que tenga, y nunca pasa de lo que cabe en
// los 12000 caracteres base64 que admite el almacén.
const PAD_BUCKETS = [256, 512, 1024, 2048, 4096, 8192]
const MAX_PLAIN = Math.floor((12000 * 3) / 4) - NONCE - MAC

function curvePair(secretKey, publicKey) {
  const sk = Buffer.alloc(sodium.crypto_box_SECRETKEYBYTES)
  const pk = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  sodium.crypto_sign_ed25519_sk_to_curve25519(sk, secretKey)
  sodium.crypto_sign_ed25519_pk_to_curve25519(pk, publicKey)
  return { sk, pk }
}

function padTo(msg) {
  const want = PAD_BUCKETS.find((b) => b >= msg.length)
  if (!want || msg.length >= MAX_PLAIN) return msg
  const size = Math.min(want, MAX_PLAIN)
  return size > msg.length ? Buffer.concat([msg, Buffer.alloc(size - msg.length, 0x20)]) : msg
}

/** @returns {string} base64( nonce | cifrado ). Con `pad` se rellena hasta el siguiente tramo de tamaño (mensajes directos). */
function seal(mySecretKey, theirPublicKeyHex, text, { pad = false } = {}) {
  const { sk, pk } = curvePair(mySecretKey, Buffer.from(theirPublicKeyHex, 'hex'))
  const raw = Buffer.from(JSON.stringify({ t: String(text) }))
  const msg = pad ? padTo(raw) : raw
  const nonce = Buffer.alloc(NONCE)
  sodium.randombytes_buf(nonce)
  const out = Buffer.alloc(msg.length + MAC)
  sodium.crypto_box_easy(out, msg, nonce, pk, sk)
  return Buffer.concat([nonce, out]).toString('base64')
}

/** Descifra con la clave del otro extremo (vale para leer lo que enviaste y lo que te enviaron). null si no es para ti. */
function open(mySecretKey, otherPublicKeyHex, box) {
  try {
    const raw = Buffer.from(box, 'base64')
    if (raw.length < NONCE + MAC + 1) return null
    const { sk, pk } = curvePair(mySecretKey, Buffer.from(otherPublicKeyHex, 'hex'))
    const msg = Buffer.alloc(raw.length - NONCE - MAC)
    if (!sodium.crypto_box_open_easy(msg, raw.subarray(NONCE), raw.subarray(0, NONCE), pk, sk)) return null
    const t = JSON.parse(msg.toString()).t
    return typeof t === 'string' ? t : null
  } catch { return null }
}

// ── Etiqueta de destinatario ──
// El directo se replica por toda la sala: quien no es de la conversación no debe poder saber a QUIÉN va. En vez del destinatario en claro, el
// evento lleva una etiqueta que solo calculan (y reconocen) los dos extremos: un hash con clave (el secreto compartido de ambos) de la caja, que
// además cambia en cada mensaje (la caja lleva un número aleatorio), así que ni siquiera se puede ver que dos mensajes son de la misma pareja.
const TAG_BYTES = 16
const tagKeys = new WeakMap() // clave secreta -> (clave pública del otro -> clave de etiquetas)

function tagKey(mySecretKey, otherPublicKeyHex) {
  let m = tagKeys.get(mySecretKey)
  if (!m) tagKeys.set(mySecretKey, (m = new Map()))
  let k = m.get(otherPublicKeyHex)
  if (!k) {
    const { sk, pk } = curvePair(mySecretKey, Buffer.from(otherPublicKeyHex, 'hex'))
    const shared = Buffer.alloc(sodium.crypto_scalarmult_BYTES)
    sodium.crypto_scalarmult(shared, sk, pk)
    k = Buffer.alloc(32)
    sodium.crypto_generichash(k, Buffer.from('humblechat/dm-tag-key/v1'), shared) // se separa el uso: el secreto compartido no se usa tal cual
    if (m.size > 2000) m.clear()
    m.set(otherPublicKeyHex, k)
  }
  return k
}

/** Etiqueta (32 hex) de la caja `box` entre yo y `otherPublicKeyHex`; la misma la calcula el otro extremo. Nunca lanza: '' si la clave no vale. */
function tag(mySecretKey, otherPublicKeyHex, box) {
  try {
    const out = Buffer.alloc(TAG_BYTES)
    sodium.crypto_generichash(out, Buffer.from('humblechat/dm-tag/v1\n' + box), tagKey(mySecretKey, otherPublicKeyHex))
    return out.toString('hex')
  } catch { return '' }
}

module.exports = { seal, open, tag, MAX_PLAIN, PAD_BUCKETS }
