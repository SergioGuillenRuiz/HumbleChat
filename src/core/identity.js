'use strict'
// Identidad local: una clave ed25519 persistente (su parte pública es tu "id") y
// tu nombre. Se crea sola la primera vez; el nombre por defecto es el del usuario del SO.
const fs = require('fs')
const { stripBidi } = require('./bidi')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const DHT = require('hyperdht')
const { LIMITS } = require('./constants')
const { Vault } = require('./vault')

function defaultName() {
  let n = 'Amigo'
  try { n = os.userInfo().username || n } catch {}
  n = n.replace(/[._-]+/g, ' ').trim() || 'Amigo'
  return n.charAt(0).toUpperCase() + n.slice(1, LIMITS.name)
}

function cleanName(s) {
  return stripBidi(s || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.name)
}

function loadIdentity(dir, vault = null) {
  vault = vault || new Vault(null)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'identity.json')
  let data = vault.readJson(file, 'identity') // cifrada en disco; si no se puede abrir, lanza (nunca se crea otra identidad encima)
  if (!data || !/^[0-9a-f]{64}$/.test(data.seed || '')) {
    data = { seed: crypto.randomBytes(32).toString('hex'), name: defaultName() }
    vault.writeJson(file, data, 'identity')
  }
  const keyPair = DHT.keyPair(Buffer.from(data.seed, 'hex'))
  const id = keyPair.publicKey.toString('hex')
  return {
    id,
    keyPair,
    get name() { return cleanName(data.name) || defaultName() },
    setName(n) {
      data.name = cleanName(n) || defaultName()
      vault.writeJson(file, data, 'identity')
      return data.name
    }
  }
}

module.exports = { loadIdentity, cleanName }
