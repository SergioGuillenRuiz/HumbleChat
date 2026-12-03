'use strict'
// «Marca de la web» de Windows (Zone.Identifier): un archivo que llega de otra persona queda marcado como venido de Internet, así que el
// sistema avisa (SmartScreen, Office en vista protegida) antes de abrir lo ejecutable. En Linux y en discos sin NTFS no hace nada.
const fs = require('fs')

function markFromInternet(file, { platform = process.platform, write = fs.writeFileSync } = {}) {
  if (platform !== 'win32' || typeof file !== 'string' || !file) return false
  try {
    write(file + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n')
    return true
  } catch { return false } // FAT/exFAT o una carpeta que no admite flujos alternativos: se sigue sin la marca
}

module.exports = { markFromInternet }
