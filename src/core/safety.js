'use strict'
// Código de seguridad entre dos personas (sin Electron). Las conexiones y los mensajes ya están atados a la clave de identidad de cada
// uno (no se puede suplantar una identidad que existe), pero NADA demuestra que esa clave sea la persona que crees: el nombre lo elige
// cada uno. Este código se calcula igual en los dos equipos a partir de AMBAS identidades; si coincide al compararlo por otro medio
// (en persona, por teléfono…), esa clave es la suya. Un intruso con otra clave obtendría un código distinto.
const crypto = require('crypto')

const HEX64 = /^[0-9a-f]{64}$/
const GROUPS = 6 // 6 grupos de 5 cifras = 30 dígitos (~99 bits)

/** @returns {string} p. ej. «04817 99120 33405 71882 20964 58713», igual en los dos equipos */
function safetyCode(idA, idB) {
  if (!HEX64.test(idA) || !HEX64.test(idB)) throw new Error('Identidad no válida.')
  const [x, y] = idA < idB ? [idA, idB] : [idB, idA] // el orden no importa: el mismo código para los dos
  const h = crypto.createHash('sha256').update('humblechat-seguridad-v1\n' + x + '\n' + y).digest()
  const out = []
  for (let i = 0; i < GROUPS; i++) out.push(String(h.readUInt32BE(i * 4) % 100000).padStart(5, '0'))
  return out.join(' ')
}

module.exports = { safetyCode }
