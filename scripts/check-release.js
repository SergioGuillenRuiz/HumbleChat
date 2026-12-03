'use strict'
// Comprueba que una carpeta con lo compilado trae TODOS los archivos que lleva una publicación (los instaladores y lo que usa el
// actualizador) y nada más. Lo usa el flujo de publicación antes de crear la release:  node scripts/check-release.js <carpeta> <versión>
const fs = require('fs')
const path = require('path')

const expected = (v) => [
  `Pchat-Setup-${v}.exe`, `Pchat-Setup-${v}.exe.blockmap`, `Pchat-${v}-portable.exe`, `Pchat-${v}-win.zip`,
  `Pchat-${v}-x86_64.AppImage`, `Pchat-${v}.pacman`, 'latest.yml', 'latest-linux.yml'
]

function check(dir, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, missing: [], extra: [], why: 'versión inválida: ' + version }
  const have = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile())
  const want = expected(version)
  const missing = want.filter((f) => !have.includes(f))
  const extra = have.filter((f) => !want.includes(f))
  const empty = want.filter((f) => have.includes(f) && fs.statSync(path.join(dir, f)).size === 0)
  return { ok: !missing.length && !extra.length && !empty.length, missing, extra, empty, files: want }
}

module.exports = { check, expected }

if (require.main === module) {
  const [dir, version] = process.argv.slice(2)
  const r = check(dir, version)
  if (!r.ok) { console.error('La publicación NO está completa:', JSON.stringify(r)); process.exit(1) }
  console.log('Completa: ' + r.files.join(', '))
}
