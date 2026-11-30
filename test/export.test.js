'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildExport, safeFileName, esc } = require('../src/core/exporthtml')

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const nameOf = (id) => ({ [A]: 'Ana <b>', [B]: 'Beto' })[id] || 'Alguien'

test('todo lo que viene de los mensajes va escapado: ni scripts ni etiquetas', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)> & "comillas"'
  const { html } = buildExport({
    roomName: '</title><script>alert(3)</script>', exportedAt: Date.now(), nameOf,
    sections: [{ title: '<i>canal</i>', kind: 'canal', events: [{ a: A, n: 1, ts: 1700000000000, text: evil, att: [{ h: 'h'.repeat(64), name: '"><script>x</script>.png', mime: 'image/png', size: 5 }] }] }],
    attRel: () => 'adjuntos/"><script>y</script>.png'
  })
  assert.ok(!/<script>/i.test(html.replace(/<style>[\s\S]*?<\/style>/, '')), 'no hay etiquetas script en el documento')
  assert.ok(!/<img src=x/i.test(html), 'la etiqueta del mensaje no se interpreta')
  assert.ok(!/onerror=alert\(2\)>/.test(html.replace(/&lt;img src=x onerror=alert\(2\)&gt;/g, '')), 'sin atributos peligrosos reales')
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /Ana &lt;b&gt;/, 'el nombre también se escapa')
  assert.match(html, /Content-Security-Policy/)
})

test('menciones como @nombre, saltos de línea, editado y adjuntos incluidos o no', () => {
  const { html, json } = buildExport({
    roomName: 'Sala', exportedAt: 1700000000000, nameOf,
    sections: [{ title: 'general', kind: 'canal', events: [
      { a: B, n: 2, ts: 1700000001000, text: `hola <@${A}>\nsegunda línea`, edited: true },
      { a: A, n: 3, ts: 1700000002000, text: '', att: [{ name: 'foto.png', mime: 'image/png', size: 9 }, { name: 'grande.zip', mime: 'application/zip', size: 99 }] }
    ] }],
    attRel: (a) => (a.name === 'foto.png' ? 'adjuntos/1-foto.png' : null)
  })
  assert.match(html, /@Ana &lt;b&gt;/)
  assert.match(html, /hola .*<br>segunda línea/)
  assert.match(html, /editado/)
  assert.match(html, /<img src="adjuntos\/1-foto\.png"/)
  assert.match(html, /grande\.zip.*no incluido/)
  const m = json.secciones[0].mensajes
  assert.equal(m[0].texto, 'hola @Ana <b>\nsegunda línea')
  assert.equal(m[0].editado, true)
  assert.equal(m[1].adjuntos[0].archivo, 'adjuntos/1-foto.png')
  assert.equal(m[1].adjuntos[1].archivo, null)
  assert.ok(JSON.parse(JSON.stringify(json)))
})

test('nombres de archivo seguros en cualquier sistema', () => {
  assert.equal(safeFileName('../../etc/passwd'), '_.._etc_passwd', 'sin rutas')
  assert.ok(!/[\\/:*?"<>|]/.test(safeFileName('a/b\\c:d*e?f"g<h>i|j.txt')))
  assert.equal(safeFileName('con.txt'), '_con.txt')
  assert.equal(safeFileName(''), 'archivo')
  assert.equal(safeFileName('   ...  '), 'archivo')
  assert.ok(safeFileName('x'.repeat(300) + '.pdf').length <= 80)
  assert.ok(safeFileName('x'.repeat(300) + '.pdf').endsWith('.pdf'))
  assert.equal(esc(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;')
})

test('sin mensajes también produce un documento válido', () => {
  const { html, json } = buildExport({ roomName: 'Vacía', exportedAt: Date.now(), nameOf, sections: [{ title: 'general', kind: 'canal', events: [] }] })
  assert.match(html, /Sin mensajes/)
  assert.equal(json.secciones[0].mensajes.length, 0)
})
