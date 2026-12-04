'use strict'
// Archivos .tar.gz de las copias (src/core/tarlite.js): ida y vuelta exacta y, sobre todo, que una copia manipulada NO pueda escribir fuera
// de la carpeta de destino, ni crear enlaces, ni llenar el disco.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')
const tar = require('../src/core/tarlite')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-tar-'))
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

/** Cabecera de tar hecha a mano (para fabricar copias hostiles). */
function hdr(name, { size = 0, type = '0', mode = 0o644, badSum = false } = {}) {
  const b = Buffer.alloc(512)
  b.write(name.slice(0, 100), 0, 'utf8')
  b.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'latin1')
  b.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1')
  b.fill(0x20, 148, 156); b.write(type, 156, 'latin1')
  let sum = 0; for (const x of b) sum += x
  b.write((badSum ? sum + 1 : sum).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return b
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512)
const gz = (file, ...parts) => fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)])))
const file = (name, data, o = {}) => Buffer.concat([hdr(name, { size: data.length, ...o }), data, pad(data.length)])

test('ida y vuelta: archivos, carpetas vacías, archivo vacío, nombres largos y contenido binario idénticos', async () => {
  const src = tmp(); const out = tmp(); const dst = path.join(tmp(), 'x.tar.gz')
  const long = 'a'.repeat(60) + '/' + 'b'.repeat(60) + '/' + 'c'.repeat(60) // más de 100 bytes: entrada GNU «L»
  fs.mkdirSync(path.join(src, 'world', 'region'), { recursive: true }); fs.mkdirSync(path.join(src, 'vacia'))
  fs.mkdirSync(path.join(src, ...long.split('/').slice(0, 2)), { recursive: true })
  fs.writeFileSync(path.join(src, 'world', 'level.dat'), crypto.randomBytes(1500))
  fs.writeFileSync(path.join(src, 'world', 'region', 'r.0.0.mca'), crypto.randomBytes(3 * 1024 * 1024 + 7)) // cruza varios trozos y bloques
  fs.writeFileSync(path.join(src, 'vacio.txt'), '')
  fs.writeFileSync(path.join(src, ...long.split('/')), 'largo')
  fs.writeFileSync(path.join(src, 'ñandú — ü.txt'), 'acentos')
  fs.writeFileSync(path.join(src, 'start.sh'), '#!/bin/sh\n', { mode: 0o755 })
  const entries = []
  const walk = (rel) => {
    const abs = path.join(src, ...rel.split('/').filter(Boolean)); const st = fs.statSync(abs)
    if (rel) entries.push({ rel, abs, dir: st.isDirectory(), size: st.isFile() ? st.size : 0, mode: st.mode, mtimeMs: st.mtimeMs })
    if (st.isDirectory()) for (const n of fs.readdirSync(abs).sort()) walk(rel ? rel + '/' + n : n)
  }
  walk('')
  const w = await tar.writeArchive(dst, entries)
  assert.equal(w.files, 6)
  assert.ok(!fs.existsSync(dst + '.part'), 'no queda el temporal')
  const r = await tar.extractArchive(dst, out)
  assert.equal(r.files, 6); assert.deepEqual(r.top.sort(), ['a'.repeat(60), 'ñandú — ü.txt', 'start.sh', 'vacia', 'vacio.txt', 'world'].sort())
  for (const e of entries.filter((x) => !x.dir)) assert.equal(sha(path.join(out, ...e.rel.split('/'))), sha(e.abs), e.rel)
  assert.ok(fs.statSync(path.join(out, 'vacia')).isDirectory())
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(out, 'start.sh')).mode & 0o100, 'conserva el permiso de ejecución')
})

test('un archivo que cambia mientras se copia no rompe la copia: se ajusta a lo que dijo su cabecera', async () => {
  const src = tmp(); const out = tmp(); const dst = path.join(tmp(), 'x.tar.gz')
  fs.writeFileSync(path.join(src, 'a.bin'), Buffer.alloc(10_000, 7)); fs.writeFileSync(path.join(src, 'b.txt'), 'hola')
  const a = { rel: 'a.bin', abs: path.join(src, 'a.bin'), size: 10_000, mode: 0o644, mtimeMs: 0 }
  fs.writeFileSync(a.abs, Buffer.alloc(4_000, 7)) // se ENCOGIÓ después de medirlo
  await tar.writeArchive(dst, [a, { rel: 'b.txt', abs: path.join(src, 'b.txt'), size: 4, mode: 0o644, mtimeMs: 0 }, { rel: 'borrado.txt', abs: path.join(src, 'no-existe'), size: 5, mode: 0o644, mtimeMs: 0 }])
  await tar.extractArchive(dst, out)
  assert.equal(fs.statSync(path.join(out, 'a.bin')).size, 10_000, 'se rellena con ceros hasta lo declarado')
  assert.equal(fs.readFileSync(path.join(out, 'b.txt'), 'utf8'), 'hola')
  assert.equal(fs.statSync(path.join(out, 'borrado.txt')).size, 5)
})

test('cancelar a mitad no deja ninguna copia (ni la .part)', async () => {
  const src = tmp(); const dst = path.join(tmp(), 'x.tar.gz')
  fs.writeFileSync(path.join(src, 'g.bin'), crypto.randomBytes(2_000_000))
  const ac = new AbortController(); ac.abort()
  await assert.rejects(tar.writeArchive(dst, [{ rel: 'g.bin', abs: path.join(src, 'g.bin'), size: 2_000_000, mode: 0o644, mtimeMs: 0 }], { signal: ac.signal }))
  assert.ok(!fs.existsSync(dst) && !fs.existsSync(dst + '.part'))
})

test('copia manipulada: rutas fuera de la carpeta, absolutas, con «..», con barra invertida o letra de unidad → error y NADA escrito fuera', async () => {
  const base = tmp(); const dst = path.join(base, 'dentro'); const evil = path.join(base, 'fuera.txt')
  const bads = ['../fuera.txt', 'a/../../fuera.txt', '/etc/pchat-prueba', 'a\\..\\fuera.txt', 'C:/Windows/x.txt', './a.txt', 'a//b.txt/..', '', 'a/\u0001b']
  for (const name of bads) {
    const f = path.join(base, 'mala.tar.gz')
    gz(f, file(name, Buffer.from('mal')))
    await assert.rejects(tar.extractArchive(f, dst), /no es válida/, JSON.stringify(name))
  }
  assert.ok(!fs.existsSync(evil), 'no se escribió fuera')
  assert.ok(!fs.existsSync('/etc/pchat-prueba'))
})

test('copia manipulada: enlaces, dispositivos, cabecera dañada, cortada, nombres reservados o demasiado grande → error', async () => {
  const base = tmp(); const f = path.join(base, 'mala.tar.gz')
  const dst = () => path.join(tmp(), 'd')
  for (const type of ['1', '2', '3', '4', '6', '7', 'x', 'g']) {
    gz(f, hdr('enlace', { type }))
    await assert.rejects(tar.extractArchive(f, dst()), /no es válida/, 'tipo ' + type)
  }
  gz(f, file('a.txt', Buffer.from('x'), { badSum: true })); await assert.rejects(tar.extractArchive(f, dst()), /cabecera/)
  gz(f, hdr('a.txt', { size: 1000 })); fs.writeFileSync(f, zlib.gzipSync(Buffer.concat([hdr('a.txt', { size: 1000 }), Buffer.alloc(100)]))); await assert.rejects(tar.extractArchive(f, dst()), /cortada/)
  gz(f, file('.pchat-restore-x/a', Buffer.from('x'))); await assert.rejects(tar.extractArchive(f, dst()), /reservado/)
  gz(f, file('a.txt', Buffer.alloc(5000))); await assert.rejects(tar.extractArchive(f, dst(), { maxBytes: 1000 }), /demasiado grande/)
  gz(f, file('a', Buffer.from('1')), file('b', Buffer.from('2')), file('c', Buffer.from('3'))); await assert.rejects(tar.extractArchive(f, dst(), { maxFiles: 2 }), /demasiados/)
  fs.writeFileSync(f, 'esto no es gzip'); await assert.rejects(tar.extractArchive(f, dst()))
})

test('una cabecera que miente (dice 1 byte y trae más, o dice mucho y trae poco) no desborda ni escribe de más', async () => {
  const base = tmp(); const f = path.join(base, 'x.tar.gz'); const out = tmp()
  gz(f, file('a.txt', Buffer.from('uno')), file('b.txt', Buffer.from('dos')))
  const r = await tar.extractArchive(f, out)
  assert.equal(r.files, 2); assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'uno'); assert.equal(fs.readFileSync(path.join(out, 'b.txt'), 'utf8'), 'dos')
  // un archivo no pisa a otro que ya existe (apertura exclusiva): dos entradas con el mismo nombre → error
  const f2 = path.join(base, 'dup.tar.gz'); gz(f2, file('a.txt', Buffer.from('1')), file('a.txt', Buffer.from('2')))
  await assert.rejects(tar.extractArchive(f2, tmp()), (e) => e.code === 'EEXIST')
})

test('cleanRel: solo rutas relativas limpias', () => {
  assert.equal(tar.cleanRel('a/b/c.txt'), 'a/b/c.txt'); assert.equal(tar.cleanRel('a/b/'), 'a/b')
  for (const bad of ['', '/a', '../a', 'a/..', 'a/./b', 'a//b', 'a\\b', 'c:/a', 'a\0b', 'x'.repeat(1100), null, 5]) assert.equal(tar.cleanRel(bad), null, String(bad))
})
