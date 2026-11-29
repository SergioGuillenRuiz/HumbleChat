'use strict'
// La clave del cifrado en reposo (ver core/vault.js). Se crea sola la primera vez y no hay nada que hacer después: queda guardada
// en el llavero del sistema (Windows DPAPI, macOS Keychain, Linux libsecret/KWallet), atada a la sesión del usuario del sistema.
// Sin llavero (p. ej. Linux sin libsecret) se guarda en un archivo de 0600 junto a los datos: no cifra «de verdad» (quien lea el
// perfil entero la tiene), pero deja el historial ilegible para un vistazo, una copia suelta o una herramienta que busque texto.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

/** El llavero guarda la clave pero ya no se puede abrir (otro usuario del sistema, llavero reiniciado…). */
class VaultLocked extends Error {}

function osAvailable(safeStorage) {
  try {
    return safeStorage.isEncryptionAvailable() && (safeStorage.getSelectedStorageBackend?.() || '') !== 'basic_text'
  } catch { return false }
}

/**
 * @returns {{ key: Buffer, mode: 'os'|'file'|'env' }}
 * @throws {VaultLocked} si ya había clave en el llavero y no se puede abrir: no se inventa otra (los datos cifrados quedarían perdidos)
 */
function loadVaultKey({ dir, safeStorage, env = process.env }) {
  if (/^[0-9a-f]{64}$/i.test(env.HUMBLECHAT_VAULT_KEY || '')) return { key: Buffer.from(env.HUMBLECHAT_VAULT_KEY, 'hex'), mode: 'env' } // solo pruebas
  const file = path.join(dir, 'vault.bin')
  let rec = null
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  const save = (r) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(r), { mode: 0o600 }); fs.renameSync(file + '.tmp', file) }

  if (rec && (rec.mode === 'os' || rec.mode === 'file') && typeof rec.data === 'string') {
    let key
    if (rec.mode === 'os') {
      try { key = Buffer.from(safeStorage.decryptString(Buffer.from(rec.data, 'base64')), 'hex') } catch { throw new VaultLocked('No se pudo abrir la clave en el llavero del sistema') }
    } else key = Buffer.from(rec.data, 'base64')
    if (key.length !== 32) throw new VaultLocked('La clave de cifrado guardada no es válida')
    if (rec.mode === 'file' && osAvailable(safeStorage)) { // ahora hay llavero: la clave pasa a guardarse ahí
      try { save({ v: 1, mode: 'os', data: safeStorage.encryptString(key.toString('hex')).toString('base64') }); return { key, mode: 'os' } } catch {}
    }
    return { key, mode: rec.mode }
  }

  const key = crypto.randomBytes(32)
  if (osAvailable(safeStorage)) {
    try { save({ v: 1, mode: 'os', data: safeStorage.encryptString(key.toString('hex')).toString('base64') }); return { key, mode: 'os' } } catch {}
  }
  save({ v: 1, mode: 'file', data: key.toString('base64') })
  return { key, mode: 'file' }
}

module.exports = { loadVaultKey, VaultLocked }
