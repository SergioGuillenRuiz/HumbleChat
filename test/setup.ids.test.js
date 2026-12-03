'use strict'
// La pantalla de bienvenida (setup.html) y su código (setup.js) tienen que seguir de acuerdo: si un elemento que busca el código se
// quita del HTML (pasó al reordenar la pantalla de recuperación: desapareció el panel de restaurar la copia), la bienvenida se rompe
// sin avisar hasta que una prueba con Electron real intenta usarla. Esto lo caza en segundos, sin arrancar nada.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const dir = path.join(__dirname, '..', 'src', 'renderer')
const js = fs.readFileSync(path.join(dir, 'setup.js'), 'utf8')
const html = fs.readFileSync(path.join(dir, 'setup.html'), 'utf8')

test('todos los elementos que usa setup.js existen en setup.html, una sola vez', () => {
  const used = new Set([...js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]))
  assert.ok(used.size > 15, 'se esperaba encontrar los elementos de la bienvenida (¿cambió la forma de buscarlos?)')
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  for (const id of used) assert.equal(ids.filter((x) => x === id).length, 1, `#${id}: debe haber exactamente uno en setup.html`)
})

test('los paneles de restaurar y de recuperar la cuenta siguen completos', () => {
  for (const id of ['restoring', 'phrase', 'rerror', 'restoreGo', 'recovering', 'reccode', 'reccopy', 'reccancel', 'recprogress', 'recconfirm', 'recyes', 'recno', 'recerror']) {
    assert.ok(html.includes(`id="${id}"`), `falta #${id}`)
  }
})
