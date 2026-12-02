'use strict'
// Registro de salas del usuario (sin Electron: todo llega por parámetros, para poder probarlo).
//
// Cada sala tiene su llave (que cambia por épocas cuando se echa a alguien o se renueva: ver gov.js), un nombre que solo ve quien la tiene y SU PROPIA carpeta de historial y adjuntos, de modo que
// lo de una sala nunca se mezcla ni se sincroniza con otra. La identidad (tu ID y tu nombre) es una sola para todas:
// vive en `<datos>/data/identity.json`.
//
//   <datos>/rooms.json            lista de salas y la activa (lleva las llaves: modo 0600)
//   <datos>/data/                 la sala de antes de existir las salas múltiples conserva aquí su historial (sin moverlo)
//   <datos>/rooms/<huella>/       las demás (la huella es la de la PRIMERA llave: el id y la carpeta no cambian al cambiar de llave)
//
// Con HUMBLECHAT_KEY (pruebas y despliegues fijos) hay una sola sala, fijada, y rooms.json ni se lee ni se escribe.
const fs = require('fs')
const path = require('path')
const { Vault } = require('../core/vault')
const { fingerprint } = require('../core/groupkey')

const LEGACY_DIR = 'data'
const NAME_MAX = 32
const ID = /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/
const HEX64 = /^[0-9a-f]{64}$/

function cleanRoomName(s) {
  return String(s ?? '').replace(/\p{Cc}/gu, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX)
}

class RoomStore {
  /**
   * @param {string} userDataDir carpeta de datos del usuario
   * @param {object} [o]
   * @param {string} [o.fixedKey] sala fijada por el entorno: modo de una sola sala sin persistencia
   * @param {string} [o.defaultName] nombre de la primera sala
   * @param {import('../core/vault').Vault} [o.vault] cifrado en reposo (rooms.json lleva las llaves de las salas)
   */
  constructor(userDataDir, { fixedKey = null, defaultName = 'Pchat', vault = null } = {}) {
    this.vault = vault || new Vault(null)
    this.root = userDataDir
    this.file = path.join(userDataDir, 'rooms.json')
    this.defaultName = defaultName
    this.locked = !!fixedKey
    this.rooms = []
    this.activeId = null
    if (fixedKey) {
      const r = { id: fingerprint(fixedKey), key: fixedKey, name: defaultName, dir: LEGACY_DIR, addedAt: 0 }
      this.rooms = [r]
      this.activeId = r.id
    } else this._load()
  }

  _load() {
    let data = null
    let raw
    try { raw = fs.readFileSync(this.file) } catch { return } // aún no hay salas guardadas
    const plain = this.vault.openFile(raw, 'rooms')
    if (!plain) throw new Error('No se pueden descifrar las salas guardadas: falta la clave de cifrado o es otra') // nunca se pisa
    try { data = JSON.parse(plain.toString('utf8')) } catch { // un rooms.json estropeado no se pisa: se guarda aparte por si hay que recuperar llaves
      try { fs.copyFileSync(this.file, this.file + '.corrupto') } catch {}
      return
    }
    if (!data || !Array.isArray(data.rooms)) return
    this._migrate = this.vault.on && !this.vault.isSealedFile(raw) // estaba en claro (versión anterior): se guarda cifrado al terminar de cargar
    const seen = new Set()
    for (const r of data.rooms) {
      if (!r || typeof r.key !== 'string' || r.key.length < 16) continue
      const id = typeof r.id === 'string' && ID.test(r.id) ? r.id : fingerprint(r.key) // el id se guarda: no sale de la llave actual
      if (seen.has(id)) continue
      seen.add(id)
      const now = Date.now()
      this.rooms.push({
        id, key: r.key,
        name: (r.name === 'HumbleChat' ? 'Pchat' : cleanRoomName(r.name)) || this.defaultName, // el nombre por defecto de antes (la aplicación se llamaba HumbleChat) pasa a ser el nuevo
        dir: r.dir === LEGACY_DIR ? LEGACY_DIR : path.join('rooms', id),
        addedAt: Number(r.addedAt) || 0,
        ...(Number.isInteger(r.epoch) && r.epoch > 0 ? { epoch: r.epoch } : {}),
        ...(Array.isArray(r.oldKeys) ? { oldKeys: r.oldKeys.filter((k) => k && HEX64.test(k.key) && k.until > now).slice(0, 4).map((k) => ({ key: k.key, until: k.until })) } : {}),
        ...(r.founder === true ? { founder: true } : {}),
        ...(r.joining === true ? { joining: true } : {})
      })
    }
    this.activeId = this.rooms.some((r) => r.id === data.active) ? data.active : this.rooms[0]?.id ?? null
    if (this._migrate) this.save()
  }

  save() {
    if (this.locked) return
    fs.mkdirSync(this.root, { recursive: true })
    this.vault.writeFile(this.file, Buffer.from(JSON.stringify({ v: 1, active: this.activeId, rooms: this.rooms }, null, 1)), 'rooms')
  }

  list() { return this.rooms.slice() }
  get(id) { return this.rooms.find((r) => r.id === id) || null }
  get active() { return this.get(this.activeId) }
  /** La sala a la que pertenece esa llave (la actual o una anterior que aún se escucha), o null. */
  byKey(key) {
    const fp = fingerprint(key)
    return this.rooms.find((r) => fingerprint(r.key) === fp || (r.oldKeys || []).some((k) => fingerprint(k.key) === fp)) || null
  }
  has(key) { return !!this.byKey(key) }

  /** Carpeta del historial de una sala (absoluta). */
  dirOf(room) { return path.join(this.root, room.dir) }
  /** Carpeta de la identidad, compartida por todas las salas. */
  get identityDir() { return path.join(this.root, LEGACY_DIR) }

  nextName() {
    const taken = new Set(this.rooms.map((r) => r.name))
    for (let i = this.rooms.length + 1; ; i++) if (!taken.has('Sala ' + i)) return 'Sala ' + i
  }

  /**
   * Añade una sala (si esa llave ya está, no se duplica: se devuelve la que hay).
   * `adoptLegacy`: la llave de antes de las salas múltiples; su historial ya está en `data/` y se queda ahí.
   * `founder`: la sala la acaba de crear esta persona (ella constituye las votaciones).
   * `joining`: llega con el código de una sala ajena y aún no lo han admitido (no se anuncia ni acepta llamadas: ver node.js `_firewall`).
   */
  add(key, { name, adoptLegacy = false, founder = false, joining = false } = {}) {
    if (this.locked) throw new Error('La sala está fijada por la variable HUMBLECHAT_KEY y no se puede cambiar desde aquí.')
    const id = fingerprint(key)
    const existing = this.byKey(key)
    if (existing) return existing
    const legacyHistory = adoptLegacy && !this.rooms.some((r) => r.dir === LEGACY_DIR) && fs.existsSync(path.join(this.root, LEGACY_DIR, 'log'))
    const room = {
      id, key,
      name: cleanRoomName(name) || (this.rooms.length ? this.nextName() : this.defaultName),
      dir: legacyHistory ? LEGACY_DIR : path.join('rooms', id),
      addedAt: Date.now(),
      ...(founder ? { founder: true } : {}),
      ...(joining && !founder ? { joining: true } : {})
    }
    this.rooms.push(room)
    if (!this.activeId) this.activeId = id
    this.save()
    return room
  }

  /** Ya es miembro (o la sala es de las de antes): deja de estar «entrando». */
  setJoining(id, on) {
    const r = this.get(id)
    if (!r || (r.joining === true) === !!on) return
    if (on) r.joining = true
    else delete r.joining
    this.save()
  }

  setActive(id) {
    if (!this.get(id)) throw new Error('Esa sala no existe.')
    this.activeId = id
    this.save()
  }

  /** La llave de la sala cambió (se echó a alguien o se renovó): se guarda la nueva y las anteriores que aún se escuchan. */
  setKey(id, { key, oldKeys = [], epoch = 0 }) {
    const r = this.get(id)
    if (!r || !HEX64.test(key)) return
    r.key = key
    r.epoch = epoch
    r.oldKeys = oldKeys.filter((k) => k && HEX64.test(k.key)).slice(0, 4).map((k) => ({ key: k.key, until: k.until }))
    this.save()
  }

  rename(id, name) {
    const r = this.get(id)
    const n = cleanRoomName(name)
    if (!r || !n) throw new Error('El nombre no puede estar vacío.')
    r.name = n
    this.save()
    return n
  }

  /** Quita la sala. Con `deleteData` borra también su historial y adjuntos (nunca la identidad). */
  remove(id, { deleteData = false } = {}) {
    if (this.locked) throw new Error('La sala está fijada por la variable HUMBLECHAT_KEY y no se puede cambiar desde aquí.')
    const r = this.get(id)
    if (!r) return
    this.rooms = this.rooms.filter((x) => x.id !== id)
    if (this.activeId === id) this.activeId = this.rooms[0]?.id ?? null
    this.save()
    if (deleteData) this._deleteData(r)
  }

  _deleteData(r) {
    const dir = this.dirOf(r)
    if (r.dir === LEGACY_DIR) { // aquí también vive identity.json: solo se borra lo de la sala
      for (const f of ['log', 'blobs', 'dht-nodes.json']) fs.rmSync(path.join(dir, f), { recursive: true, force: true })
    } else fs.rmSync(dir, { recursive: true, force: true })
  }
}

module.exports = { RoomStore, cleanRoomName, LEGACY_DIR }
