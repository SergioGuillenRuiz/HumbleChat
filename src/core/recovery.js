'use strict'
// Recuperar tu cuenta con ayuda de amigos, sin servidor y sin contraseña que recordar: la copia de tu cuenta (la misma de backup.js:
// tu identidad y las llaves de tus salas) se cifra con una clave aleatoria K; la copia cifrada se la das a tus amigos junto con una PARTE
// de K cada uno (Shamir: con k de n partes se recupera K, con menos no se sabe nada). Si pierdes el equipo, abres Pchat en otro, pides
// «recuperar con amigos», y k amigos le dan al equipo nuevo su parte (por una conexión directa con el equipo nuevo, que solo ese equipo puede
// contestar) y la copia cifrada: con ellas se reconstruye K y se abre la cuenta.
//
// Qué sabe cada uno:
//   · un amigo: una parte de K y la copia cifrada. Solo con eso, NADA (necesita k partes, y K nunca se guarda en sus equipos).
//   · tú: K, en tu equipo (cifrada en disco como todo lo demás). Con ella actualizas la copia cuando cambian tus llaves de sala.
//   · k amigos juntos SÍ pueden reconstruir K y abrir tu cuenta: es lo que significa «k de n». Elige amigos que no se conozcan entre sí
//     o que no se confabulen, y recuerda que quien los convenza a k de ellos de que es otra persona se hará pasar por ti.
//
// Este módulo es PURO (sin Electron ni red): partes, códigos, mensajes y apertura. La red (el equipo nuevo) está en recoverysession.js.
const crypto = require('crypto')
const DHT = require('hyperdht')
const { split, combine } = require('./shamir')
const backup = require('./backup')

const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`)
const SET_RE = HEX(32)
const ID_RE = HEX(64)
const SHARE_RE = HEX(64) // 32 bytes
const CHECK_RE = HEX(64)
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const LIMITS = Object.freeze({
  MIN_N: 2, MAX_N: 7, // amigos que guardan una parte (con solo 2 hacen falta los dos: sin margen, pero es lo que permite un grupo pequeño)
  MAX_BLOB_B64: 175_000, // copia cifrada (~128 KB): una cuenta con decenas de salas cabe de sobra
  MAX_MSG: 262_144, // un mensaje de custodia
  MAX_TRIES: 20000, // combinaciones que se prueban al abrir (acota el trabajo si alguien manda variantes a propósito; cada una sin pasar el filtro rápido cuesta microsegundos)
  MAX_VARIANTS: 6, // versiones distintas de una misma parte (mismo número) que se consideran
  MAX_BLOBS: 4 // copias distintas que se consideran
})

class RecoveryError extends Error {
  /** @param {'codigo'|'formato'|'pocas'|'invalida'|'config'} code */
  constructor(code, message) { super(message); this.name = 'RecoveryError'; this.code = code }
}

// ───────────── Validación ─────────────
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const only = (o, ...keys) => { const own = Object.keys(o); return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k)) }
const int = (n, lo, hi) => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi
const isBlob = (b) => typeof b === 'string' && b.length >= 40 && b.length <= LIMITS.MAX_BLOB_B64 && B64_RE.test(b)

/** Una parte con su copia → copia limpia, o null. Nunca lanza. */
function cleanPackage(p) {
  try {
    if (!isObj(p) || !only(p, 'v', 'set', 'i', 't', 'n', 'share', 'check', 'owner', 'blob', 'at')) return null
    if (p.v !== 1 || !SET_RE.test(p.set) || !int(p.n, LIMITS.MIN_N, LIMITS.MAX_N) || !int(p.t, 2, p.n) || !int(p.i, 1, p.n)) return null
    if (!SHARE_RE.test(p.share) || !CHECK_RE.test(p.check) || !ID_RE.test(p.owner) || !isBlob(p.blob) || !int(p.at, 0, 2 ** 53)) return null
    return { v: 1, set: p.set, i: p.i, t: p.t, n: p.n, share: p.share, check: p.check, owner: p.owner, blob: p.blob, at: p.at }
  } catch { return null }
}

/** Un mensaje de custodia (de quien lo guarda a quien lo entrega, y al revés) → copia limpia `{k, …}` o null. Nunca lanza. */
function cleanMsg(d) {
  try {
    if (!isObj(d) || typeof d.k !== 'string' || JSON.stringify(d).length > LIMITS.MAX_MSG) return null
    switch (d.k) {
      case 'put': { if (!only(d, 'k', 'pkg')) return null; const pkg = cleanPackage(d.pkg); return pkg ? { k: 'put', pkg } : null } // el dueño te pide guardar una parte
      case 'upd': return only(d, 'k', 'set', 'blob', 'at') && SET_RE.test(d.set) && isBlob(d.blob) && int(d.at, 0, 2 ** 53) ? { k: 'upd', set: d.set, blob: d.blob, at: d.at } : null // copia nueva
      case 'del': return only(d, 'k', 'set') && SET_RE.test(d.set) ? { k: 'del', set: d.set } : null // ya no la guardes
      case 'uack': return only(d, 'k', 'set', 'at') && SET_RE.test(d.set) && int(d.at, 0, 2 ** 53) ? { k: 'uack', set: d.set, at: d.at } : null // el amigo ya guarda la copia de esta versión
      case 'dack': return only(d, 'k', 'set') && SET_RE.test(d.set) ? { k: 'dack', set: d.set } : null // el amigo ya no guarda nada de este reparto
      case 'ack': return only(d, 'k', 'set', 'ok') && SET_RE.test(d.set) && typeof d.ok === 'boolean' ? { k: 'ack', set: d.set, ok: d.ok } : null // el amigo acepta o rechaza
      default: return null
    }
  } catch { return null }
}

// ───────────── Código de recuperación ─────────────
// El equipo nuevo se presenta con una clave pública de un solo uso; el código es esa clave en letras y cifras sin ambigüedades más 4 bytes
// de comprobación (un error al copiarlo se detecta antes de conectar). Quien tenga el código puede CONECTAR con el equipo nuevo, pero solo
// el equipo nuevo (que tiene la clave privada) puede contestar: nadie se hace pasar por él.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_CHARS = 58 // 36 bytes = 288 bits

function toBase32(buf) {
  let bits = 0; let acc = 0; let out = ''
  for (const b of buf) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { out += ALPHABET[(acc >> (bits - 5)) & 31]; bits -= 5 } acc &= (1 << bits) - 1 }
  if (bits) out += ALPHABET[(acc << (5 - bits)) & 31]
  return out
}

function fromBase32(str) {
  let bits = 0; let acc = 0; const out = []
  for (const ch of str) {
    const v = ALPHABET.indexOf(ch)
    if (v < 0) return null
    acc = (acc << 5) | v; bits += 5
    if (bits >= 8) { out.push((acc >> (bits - 8)) & 255); bits -= 8 }
    acc &= (1 << bits) - 1
  }
  if (acc !== 0) return null // los bits sobrantes deben ser cero: una sola forma de escribir cada código
  return Buffer.from(out)
}

const sum4 = (pub) => crypto.createHash('sha256').update('hc-recuperar-codigo-v1').update(pub).digest().subarray(0, 4)

/** La clave pública (32 bytes) del equipo nuevo → código para enseñar y copiar, en grupos de 5. */
function encodeCode(pub) {
  if (!Buffer.isBuffer(pub) || pub.length !== 32) throw new RangeError('clave no válida')
  return toBase32(Buffer.concat([pub, sum4(pub)])).match(/.{1,5}/g).join('-')
}

/** Lo que escribe o pega una persona → clave pública, o lanza RecoveryError('codigo'). Perdona mayúsculas, espacios y guiones. */
function decodeCode(text) {
  const s = String(text ?? '').normalize('NFKC').toUpperCase().replace(/[\s-]+/g, '')
  if (s.length !== CODE_CHARS) throw new RecoveryError('codigo', 'El código no está completo: debería tener 58 letras y cifras.')
  const bytes = fromBase32(s)
  if (!bytes || bytes.length !== 36) throw new RecoveryError('codigo', 'El código tiene caracteres que no son de los nuestros (revisa que no falte ninguno).')
  const pub = bytes.subarray(0, 32)
  if (!crypto.timingSafeEqual(bytes.subarray(32), sum4(pub))) throw new RecoveryError('codigo', 'El código no es correcto: algún carácter está mal copiado.')
  return Buffer.from(pub)
}

// ───────────── Crear el reparto ─────────────
const checkOf = (K, set, owner) => crypto.createHmac('sha256', K).update(`hc-recuperacion-v1\n${set}\n${owner}`).digest()

/**
 * Prepara lo que se reparte: la clave K, sus partes (una por amigo) y la copia cifrada con K.
 * @param {object} o
 * @param {string} o.owner identidad del dueño (64 hex)
 * @param {number} o.t partes necesarias
 * @param {number} o.n amigos que guardan una (2 a 7); t entre 2 y n (con t = n hacen falta TODOS: sin margen si alguno no está)
 * @param {Buffer} o.blob copia cifrada con K (backup.createBackup con phrase = K en hexadecimal)
 * @param {Buffer} o.K clave de 32 bytes
 * @returns {{ set: string, packages: object[], at: number }}
 */
function makePackages({ owner, t, n, blob, K, now = Date.now() }) {
  if (!ID_RE.test(owner || '')) throw new RecoveryError('config', 'Identidad no válida.')
  if (!int(n, LIMITS.MIN_N, LIMITS.MAX_N)) throw new RecoveryError('config', `Hacen falta entre ${LIMITS.MIN_N} y ${LIMITS.MAX_N} amigos.`)
  if (!int(t, 2, n)) throw new RecoveryError('config', 'Las partes necesarias deben ser al menos 2 (para que un solo amigo no pueda abrir tu cuenta) y no más que el número de amigos.')
  if (!Buffer.isBuffer(K) || K.length !== 32) throw new RecoveryError('config', 'Clave no válida.')
  const b64 = blob.toString('base64')
  if (!isBlob(b64)) throw new RecoveryError('config', 'La copia de la cuenta es demasiado grande.')
  const set = crypto.randomBytes(16).toString('hex')
  const check = checkOf(K, set, owner).toString('hex')
  const packages = split(K, t, n).map((s) => ({ v: 1, set, i: s.x, t, n, share: s.y.toString('hex'), check, owner, blob: b64, at: now }))
  return { set, packages, at: now }
}

/** La «frase» con la que se cifra la copia: la clave K en hexadecimal (256 bits, mucho más que una frase escrita a mano). */
const phraseOf = (K) => K.toString('hex')

// ───────────── Abrir con las partes recibidas ─────────────
function* choose(arr, k, start = 0, cur = []) {
  if (cur.length === k) { yield cur.slice(); return }
  for (let i = start; i < arr.length; i++) { cur.push(arr[i]); yield* choose(arr, k, i + 1, cur); cur.pop() }
}

function* product(lists, i = 0, cur = []) {
  if (i === lists.length) { yield cur.slice(); return }
  for (const x of lists[i]) { cur.push(x); yield* product(lists, i + 1, cur); cur.pop() }
}

const idOfSeed = (seedHex) => DHT.keyPair(Buffer.from(seedHex, 'hex')).publicKey.toString('hex')

/**
 * Con lo que han ido entregando los amigos, ¿se puede abrir la cuenta? Nadie es de fiar a priori: una parte puede venir mal (o a
 * propósito), así que se prueban combinaciones y lo que decide es el cifrado AUTENTICADO de la copia (solo la clave verdadera la abre) y
 * que la identidad de dentro sea la que dicen las partes. Cuesta una derivación de clave por combinación que pase el filtro rápido.
 * @param {object[]} received partes ya limpias (cleanPackage)
 * @returns {{ok:true, K:string, set:string, owner:string, data:object, from:number[]} | {ok:false, progress:Array<{set:string, owner:string, have:number, need:number}>}}
 */
function openPackages(received, { limits = LIMITS } = {}) {
  const groups = new Map()
  for (const p of received) { if (!groups.has(p.set)) groups.set(p.set, []); groups.get(p.set).push(p) }
  const progress = []
  let tries = 0
  for (const [set, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const owner = mostCommon(list.map((p) => p.owner))
    const ts = [...new Set(list.map((p) => p.t))].sort((a, b) => list.filter((p) => p.t === b).length - list.filter((p) => p.t === a).length).slice(0, 3)
    // varias versiones de la misma parte (mismo número): si hay trampas, se prueban; si no, hay una
    const byIdx = new Map()
    for (const p of list) {
      const arr = byIdx.get(p.i) || byIdx.set(p.i, []).get(p.i)
      if (arr.length < limits.MAX_VARIANTS && !arr.some((q) => q.share === p.share)) arr.push(p)
    }
    const idxs = [...byIdx.keys()].sort((a, b) => a - b)
    progress.push({ set, owner, have: idxs.length, need: ts[0] || 0 })
    // las copias, de la más nueva a la más vieja (todas las que abre la clave verdadera son de la misma cuenta; la última es la más al día)
    const blobs = [...new Map(list.map((p) => [p.blob, p.at])).entries()].sort((a, b) => b[1] - a[1]).slice(0, limits.MAX_BLOBS).map(([b]) => b)
    for (const t of ts) {
      if (idxs.length < t) continue
      for (const combo of choose(idxs, t)) {
        for (const variant of product(combo.map((i) => byIdx.get(i)))) {
          if (++tries > limits.MAX_TRIES) return { ok: false, progress }
          let K
          try { K = combine(variant.map((p) => ({ x: p.i, y: Buffer.from(p.share, 'hex') }))) } catch { continue }
          // filtro rápido: alguna de las partes lleva la comprobación que sale de ESTA clave (si no, es otra clave: no se gasta la derivación)
          const good = variant.find((p) => crypto.timingSafeEqual(checkOf(K, set, p.owner), Buffer.from(p.check, 'hex')))
          if (!good) continue
          // De todas las copias que esta clave abre se usa la MÁS NUEVA según la fecha de DENTRO (autenticada por el cifrado): la fecha que
          // declara cada amigo por fuera no la comprueba nadie, y un amigo podría servir una copia vieja con una fecha inflada.
          let best = null
          for (const b of blobs) {
            let data
            try { data = backup.readBackup(Buffer.from(b, 'base64'), phraseOf(K)) } catch { continue }
            if (idOfSeed(data.identity.seed) !== good.owner) continue // la identidad de dentro tiene que ser la del dueño que dicen las partes
            if (!best || data.at > best.at) best = data
          }
          if (best) return { ok: true, K: K.toString('hex'), set, owner: good.owner, data: best, from: variant.map((p) => p.i) }
        }
      }
    }
  }
  return { ok: false, progress }
}

function mostCommon(arr) {
  const c = new Map()
  for (const x of arr) c.set(x, (c.get(x) || 0) + 1)
  return [...c].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

module.exports = { LIMITS, RecoveryError, cleanPackage, cleanMsg, encodeCode, decodeCode, makePackages, phraseOf, openPackages, checkOf, idOfSeed, SET_RE, ID_RE }
