'use strict'
// Copia de seguridad de la cuenta: un solo archivo con lo que te hace ser TÚ (la identidad, el avatar y las llaves de tus salas),
// protegido con una frase. Usa el MISMO cifrado que todo lo que se guarda en el disco (vault.js: AES-256-GCM, formato HCV1); lo único
// distinto es de dónde sale la clave: la del disco vive en el llavero del equipo (y se pierde con él), la de la copia sale de la
// frase (scrypt) y por eso se puede abrir en un equipo nuevo. El historial NO va en la copia: lo devuelven tus amigos al reconectar.
//
//   archivo  'HCK1' ‖ log2(N) (1 byte) ‖ sal (16) ‖ archivo sellado HCV1 con el JSON de la cuenta
//
// Sin Electron: todo llega por parámetros, para poder probarlo.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Vault } = require('./vault')

const MAGIC = Buffer.from('HCK1')
const LOGN = 16 // N = 65536 con r = 8: ~64 MiB y unos 0,2 s; probar una frase a ciegas cuesta lo mismo cada vez
const SALT = 16
const HEX64 = /^[0-9a-f]{64}$/
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 32 símbolos sin I, O, 0 ni 1 (no se confunden al copiarlas a mano)
const MIN_OWN = 10 // longitud mínima de una frase propia
const DAY = 24 * 3600 * 1000
const MAX_VERIFIED = 2000

/** Las marcas «verificado» ({ identidad: cuándo }): solo identidades válidas y fechas numéricas. */
function cleanVerified(v) {
  const out = {}
  if (!v || typeof v !== 'object') return out
  for (const [id, at] of Object.entries(v)) {
    if (Object.keys(out).length >= MAX_VERIFIED) break
    if (HEX64.test(id) && Number.isFinite(at)) out[id] = at
  }
  return out
}

class BackupError extends Error {
  /** @param {'frase'|'formato'|'corta'|'vacia'} code */
  constructor(code, message) { super(message); this.name = 'BackupError'; this.code = code }
}

/** Una frase nueva de 100 bits (20 símbolos en grupos de 4): se apunta o se copia, y no hace falta inventarla. */
function makePhrase() {
  const b = crypto.randomBytes(20)
  let s = ''
  for (const x of b) s += ALPHABET[x & 31] // 32 símbolos: sin sesgo
  return s.match(/.{4}/g).join('-')
}

/**
 * La frase tal cual se usa para derivar la clave. Una frase generada se perdona en mayúsculas, guiones y espacios; una frase propia
 * se respeta tal cual (solo se normaliza Unicode y se recortan los extremos).
 */
function canonPhrase(input) {
  const s = String(input ?? '').normalize('NFKC').trim()
  const loose = s.replace(/[\s-]+/g, '').toUpperCase()
  if (loose.length === 20 && [...loose].every((c) => ALPHABET.includes(c))) return loose
  return s
}

function deriveKey(phrase, salt, logN) {
  return crypto.scryptSync(Buffer.from(canonPhrase(phrase), 'utf8'), salt, 32, { N: 2 ** logN, r: 8, p: 1, maxmem: 256 * 1024 * 1024 })
}

/** ¿Vale esta frase para proteger una copia? */
function checkPhrase(phrase) {
  const s = canonPhrase(phrase)
  if (!s) throw new BackupError('vacia', 'Escribe una frase o usa la que te propone la aplicación.')
  if (s.length < MIN_OWN) throw new BackupError('corta', `Una frase propia debe tener al menos ${MIN_OWN} caracteres.`)
}

/**
 * Lee lo que te define de la carpeta de la aplicación y lo deja sellado con la frase.
 * @param {object} o
 * @param {string} o.identityDir carpeta con identity.json y avatar.bin
 * @param {Array<{key:string,name:string,epoch?:number,oldKeys?:Array}>} o.rooms salas (RoomStore.list())
 * @param {Vault} o.vault cifrado del disco de este equipo (para leer lo que está guardado)
 * @param {string} o.phrase
 * @param {object} [o.verified] marcas «verificado» de la persona (solo viven en la interfaz y se pasan al guardar)
 * @returns {Buffer}
 */
function createBackup({ identityDir, rooms, vault, phrase, verified = {}, withAvatar = true }) {
  checkPhrase(phrase)
  const payload = payloadOf({ identityDir, rooms, vault, verified, withAvatar })
  const salt = crypto.randomBytes(SALT)
  const sealed = new Vault(deriveKey(phrase, salt, LOGN)).sealFile(Buffer.from(JSON.stringify(payload)), 'backup')
  return Buffer.concat([MAGIC, Buffer.from([LOGN]), salt, sealed])
}

/** Lo que lleva una copia (sin sellar). `withAvatar: false` la deja sin foto (la recuperación con amigos la quita: pesa mucho y se vuelve a sincronizar). */
function payloadOf({ identityDir, rooms, vault, verified = {}, withAvatar = true }) {
  const ident = vault.readJson(path.join(identityDir, 'identity.json'), 'identity')
  if (!ident || !HEX64.test(ident.seed || '')) throw new BackupError('formato', 'Aún no hay una identidad que guardar.')
  let avatar = null
  if (withAvatar) { try { avatar = vault.openFile(fs.readFileSync(path.join(identityDir, 'avatar.bin')), 'avatar') } catch {} }
  const now = Date.now()
  return {
    v: 1, at: now,
    identity: { seed: ident.seed, name: String(ident.name || '') },
    avatar: avatar && avatar.length ? avatar.toString('base64') : null,
    verified: cleanVerified(verified),
    // Sin `founder`: quien restaura NO debe volver a constituir las votaciones de una sala que ya las tiene.
    rooms: rooms.map((r) => ({
      key: r.key, name: r.name,
      ...(Number.isInteger(r.epoch) && r.epoch > 0 ? { epoch: r.epoch } : {}),
      ...(Array.isArray(r.oldKeys) ? { oldKeys: r.oldKeys.filter((k) => k && HEX64.test(k.key) && k.until > now).map((k) => ({ key: k.key, until: k.until })) } : {})
    }))
  }
}

/** Abre una copia con su frase. Lanza BackupError('formato') si no es una copia y BackupError('frase') si la frase no la abre. */
function readBackup(buf, phrase) {
  if (!Buffer.isBuffer(buf) || buf.length < MAGIC.length + 1 + SALT + 20 || !buf.subarray(0, 4).equals(MAGIC)) throw new BackupError('formato', 'Ese archivo no es una copia de seguridad de Pchat.')
  const logN = buf[4]
  if (logN < 14 || logN > 20) throw new BackupError('formato', 'Esa copia usa un formato que esta versión no entiende.')
  const key = deriveKey(phrase, buf.subarray(5, 5 + SALT), logN)
  const plain = new Vault(key).openFile(buf.subarray(5 + SALT), 'backup')
  if (!plain) throw new BackupError('frase', 'La frase no abre esta copia.')
  let data
  try { data = JSON.parse(plain.toString('utf8')) } catch { throw new BackupError('formato', 'La copia está dañada.') }
  if (!data || data.v !== 1 || !HEX64.test(data.identity?.seed || '') || !Array.isArray(data.rooms)) throw new BackupError('formato', 'La copia está dañada.')
  return {
    at: Number(data.at) || 0,
    identity: { seed: data.identity.seed, name: String(data.identity.name || '') },
    avatar: typeof data.avatar === 'string' && data.avatar ? Buffer.from(data.avatar, 'base64') : null,
    verified: cleanVerified(data.verified), // las copias de antes no la llevan: queda vacío
    rooms: data.rooms.filter((r) => r && typeof r.key === 'string' && r.key.length >= 16).map((r) => ({
      key: r.key, name: String(r.name || ''), epoch: Number.isInteger(r.epoch) ? r.epoch : 0,
      oldKeys: Array.isArray(r.oldKeys) ? r.oldKeys.filter((k) => k && HEX64.test(k.key) && Number(k.until) > Date.now()).slice(0, 4).map((k) => ({ key: k.key, until: Number(k.until) })) : []
    }))
  }
}

/**
 * Pone la cuenta de una copia en este equipo: la identidad y el avatar (cifrados con la clave de ESTE equipo) y las salas.
 * Si ya había otra identidad se conserva aparte (`identity.antes.json`, sigue cifrada): nunca se pierde una cuenta sin querer.
 * @param {ReturnType<typeof readBackup>} data
 * @param {{identityDir:string, store:import('../main/rooms').RoomStore, vault:Vault}} o
 * @returns {{rooms:number, name:string, replaced:boolean}}
 */
function applyBackup(data, { identityDir, store, vault }) {
  fs.mkdirSync(identityDir, { recursive: true })
  const file = path.join(identityDir, 'identity.json')
  let replaced = false
  if (fs.existsSync(file)) {
    let cur = null
    try { cur = vault.readJson(file, 'identity') } catch {}
    replaced = !!cur && cur.seed !== data.identity.seed
    if (replaced) fs.copyFileSync(file, path.join(identityDir, 'identity.antes.json'))
  }
  vault.writeJson(file, { seed: data.identity.seed, name: data.identity.name }, 'identity')
  const av = path.join(identityDir, 'avatar.bin')
  if (data.avatar && data.avatar.length) vault.writeFile(av, data.avatar, 'avatar')
  else if (replaced) fs.rmSync(av, { force: true }) // el avatar de la otra cuenta no se queda en esta
  let added = 0
  for (const r of data.rooms) {
    const had = store.has(r.key)
    const room = store.add(r.key, { name: r.name || undefined })
    if (!had) added++
    if (r.epoch || r.oldKeys.length) store.setKey(room.id, { key: r.key, oldKeys: r.oldKeys, epoch: r.epoch })
  }
  return { rooms: added, name: data.identity.name, replaced }
}

/**
 * ¿Toca recordar que no hay copia (o que está vieja)? Una vez a los 3 días de uso sin ninguna, y un mes después de la última;
 * entre recordatorios pasa una semana (sin copia) o dos (con copia vieja), así que nunca insiste.
 */
function reminderDue({ now = Date.now(), firstRunAt = 0, backupAt = 0, nagAt = 0 }) {
  if (!firstRunAt) return false
  if (!backupAt) return now - firstRunAt >= 3 * DAY && now - nagAt >= 7 * DAY
  return now - backupAt >= 30 * DAY && now - nagAt >= 14 * DAY
}

module.exports = { createBackup, payloadOf, readBackup, applyBackup, makePhrase, canonPhrase, checkPhrase, reminderDue, BackupError, MIN_OWN }
