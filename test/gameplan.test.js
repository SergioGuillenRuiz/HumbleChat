'use strict'
// Qué hay en la carpeta de un servidor y cómo se lanza (src/core/gameplan.js). Todo con archivos de verdad en carpetas temporales: sin red.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const P = require('../src/core/gameplan')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-plan-'))
const put = (dir, rel, body = '', mode) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); if (mode) fs.chmodSync(f, mode); return f }

/** Un .jar de verdad (zip sin comprimir) con estos nombres dentro. */
function makeJar(file, names) {
  const local = []; const central = []
  let off = 0
  for (const n of names) {
    const nb = Buffer.from(n)
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(nb.length, 26)
    local.push(lh, nb)
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42)
    central.push(ch, nb)
    off += 30 + nb.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat([...local, cd, eocd]))
}

test('zipNames lee el índice de un .jar y devuelve null con algo que no es un zip (o con basura)', () => {
  const d = tmp()
  makeJar(path.join(d, 'a.jar'), ['META-INF/MANIFEST.MF', 'net/minecraft/bundler/Main.class'])
  assert.deepEqual(P.zipNames(path.join(d, 'a.jar')), ['META-INF/MANIFEST.MF', 'net/minecraft/bundler/Main.class'])
  put(d, 'no.jar', 'esto no es un zip, ni de lejos')
  assert.equal(P.zipNames(path.join(d, 'no.jar')), null)
  put(d, 'vacio.jar', '')
  assert.equal(P.zipNames(path.join(d, 'vacio.jar')), null)
  assert.equal(P.zipNames(path.join(d, 'no-existe.jar')), null)
  // un índice que apunta fuera del archivo no se lee
  const f = path.join(d, 'raro.jar'); const buf = fs.readFileSync(path.join(d, 'a.jar')); buf.writeUInt32LE(0xffffff, buf.length - 6); fs.writeFileSync(f, buf)
  assert.equal(P.zipNames(f), null)
})

test('una carpeta con el server.jar de Minecraft (sin nada más): se reconoce por DENTRO del .jar, con su puerto', () => {
  const d = tmp()
  makeJar(path.join(d, 'server.jar'), ['net/minecraft/bundler/Main.class', 'version.json'])
  const a = P.analyze(d)
  assert.equal(a.game?.id, 'minecraft'); assert.equal(a.game.port, 25565)
  assert.equal(a.candidates[0].rel, 'server.jar'); assert.equal(a.candidates[0].kind, 'jar')
  assert.equal(a.mc.eula, false); assert.equal(a.mc.port, null)
  assert.equal(a.folder, path.basename(d))
})

test('Paper, Fabric y otros servidores de Minecraft también; un .jar cualquiera, no', () => {
  for (const inner of ['io/papermc/paperclip/Main.class', 'net/fabricmc/loader/impl/launch/server/FabricServerLauncher.class', 'net/minecraftforge/server/ServerMain.class']) {
    const d = tmp(); makeJar(path.join(d, 'paper-1.21.jar'), [inner])
    assert.equal(P.analyze(d).game?.id, 'minecraft', inner)
  }
  const d = tmp(); makeJar(path.join(d, 'herramienta.jar'), ['com/ejemplo/Main.class'])
  const a = P.analyze(d)
  assert.equal(a.game, null); assert.equal(a.candidates[0].rel, 'herramienta.jar')
})

test('con eula.txt y server.properties de antes: se lee el EULA ya aceptado, el puerto, los jugadores y si era «no premium»', () => {
  const d = tmp()
  put(d, 'server.jar', 'x'); put(d, 'eula.txt', '#By changing...\neula=true\n')
  put(d, 'server.properties', 'server-port=25570\nmax-players=7\nonline-mode=false\n')
  const a = P.analyze(d)
  assert.equal(a.game.id, 'minecraft')
  assert.deepEqual(a.mc, { eula: true, port: 25570, maxPlayers: 7, offline: true })
  put(d, 'eula.txt', 'eula=false\n'); put(d, 'server.properties', 'server-port=80\nmax-players=9999\nonline-mode=true\n')
  assert.deepEqual(P.analyze(d).mc, { eula: false, port: null, maxPlayers: null, offline: false })
})

test('Windows: reconoce Terraria y Valheim por el nombre del .exe y deja de lado desinstaladores y redistribuibles', () => {
  const d = tmp()
  for (const n of ['TerrariaServer.exe', 'unins000.exe', 'vc_redist.x64.exe', 'UnityCrashHandler64.exe', 'start.bat', 'LEEME.txt']) put(d, n, 'x')
  const a = P.analyze(d, { platform: 'win32' })
  assert.equal(a.game.id, 'terraria'); assert.equal(a.game.port, 7777)
  assert.deepEqual(a.candidates.map((c) => c.rel).sort(), ['TerrariaServer.exe', 'start.bat'])
  assert.equal(a.candidates[0].rel, 'TerrariaServer.exe', 'el programa del juego va antes que el .bat')
  assert.equal(a.candidates.find((c) => c.rel === 'start.bat').kind, 'script')
  const v = tmp(); put(v, 'valheim_server.exe', 'x'); put(v, 'start_server.bat', 'x')
  assert.equal(P.analyze(v, { platform: 'win32' }).game.id, 'valheim')
})

test('Linux: solo cuentan los ejecutables de verdad y los .sh; y se mira un nivel más abajo (Factorio)', { skip: process.platform === 'win32' }, () => {
  const d = tmp()
  put(d, 'bin/x64/factorio', 'x', 0o755); put(d, 'LEEME', 'x', 0o644); put(d, 'libfoo.so', 'x', 0o755); put(d, 'start.sh', '#!/bin/sh\n', 0o644); put(d, 'saves/mundo.zip', 'x')
  const a = P.analyze(d)
  assert.equal(a.game.id, 'factorio'); assert.deepEqual(a.game.protos, ['udp'])
  assert.equal(a.candidates[0].rel, 'bin/x64/factorio')
  assert.ok(a.candidates.some((c) => c.rel === 'start.sh' && c.kind === 'script'))
  assert.ok(!a.candidates.some((c) => /LEEME|libfoo|saves/.test(c.rel)))
})

test('la búsqueda tiene tope y no entra en carpetas de datos ni en enlaces', () => {
  const d = tmp()
  put(d, 'libraries/lib.jar', 'x'); put(d, 'mods/otro.jar', 'x'); put(d, 'world/region/r.jar', 'x'); put(d, 'a/b/c/profundo.jar', 'x'); put(d, 'server.jar', 'x')
  assert.deepEqual(P.analyze(d).candidates.map((c) => c.rel), ['server.jar'])
  if (process.platform !== 'win32') {
    const outside = tmp(); put(outside, 'secreto.jar', 'x')
    fs.symlinkSync(outside, path.join(d, 'enlace')); fs.symlinkSync(path.join(outside, 'secreto.jar'), path.join(d, 'atajo.jar'))
    assert.deepEqual(P.analyze(d).candidates.map((c) => c.rel), ['server.jar'], 'no se siguen enlaces simbólicos')
  }
  const big = tmp(); for (let i = 0; i < 700; i++) put(big, `s${i}.jar`, 'x')
  assert.ok(P.analyze(big).candidates.length <= 8)
  assert.throws(() => P.analyze(path.join(d, 'no-existe')), /ENOENT/)
  assert.throws(() => P.analyze(path.join(d, 'server.jar')), /no es una carpeta/)
})

test('un .jar «installer» (Forge) no se ofrece como arranque', () => {
  const d = tmp(); put(d, 'forge-1.20-installer.jar', 'x'); put(d, 'server.jar', 'x')
  assert.deepEqual(P.analyze(d).candidates.map((c) => c.rel), ['server.jar'])
})

test('splitArgs: comillas, vacíos y rechazo de lo raro', () => {
  assert.deepEqual(P.splitArgs(''), [])
  assert.deepEqual(P.splitArgs(null), [])
  assert.deepEqual(P.splitArgs('  -port 7777   -world "Mi mundo" -x=\'a b\' '), ['-port', '7777', '-world', 'Mi mundo', '-x=a b'])
  assert.deepEqual(P.splitArgs('"" a'), ['', 'a'])
  assert.throws(() => P.splitArgs('-a "sin cerrar'), /comillas/)
  assert.throws(() => P.splitArgs('a\u0000b'), /no son válidos/)
  assert.throws(() => P.splitArgs('x'.repeat(900)), /no son válidos/)
  assert.throws(() => P.splitArgs('x'.repeat(250)), /demasiados/i)
  assert.throws(() => P.splitArgs(Array.from({ length: 50 }, (_, i) => 'a' + i).join(' ')), /demasiados/i)
  assert.deepEqual(P.splitArgs('-a;rm -rf /'), ['-a;rm', '-rf', '/'], 'sin shell: el «;» es una letra más, no un comando')
})

test('buildLaunch: .jar con Java (memoria acotada, nogui solo en Minecraft), sin Java falla con NO_JAVA', () => {
  const rec = { kind: 'jar', dir: '/srv/mc', file: '/srv/mc/server.jar', game: 'minecraft', ramMb: 4096, args: ['--universe', 'x'] }
  const l = P.buildLaunch(rec, { java: '/usr/bin/java' })
  assert.equal(l.cmd, '/usr/bin/java'); assert.equal(l.cwd, '/srv/mc')
  assert.deepEqual(l.args, ['-Xms1024M', '-Xmx4096M', '-jar', '/srv/mc/server.jar', 'nogui', '--universe', 'x'])
  assert.deepEqual(P.buildLaunch({ ...rec, game: null, args: [], ramMb: 1 }, { java: 'j' }).args, ['-Xms512M', '-Xmx512M', '-jar', '/srv/mc/server.jar'])
  assert.equal(P.buildLaunch({ ...rec, ramMb: 1e9 }, { java: 'j' }).args[1], '-Xmx65536M')
  assert.throws(() => P.buildLaunch(rec, {}), /NO_JAVA/)
})

test('buildLaunch: scripts y programas, sin shell salvo el .bat de Windows (todo entre comillas, sin comillas dentro)', () => {
  const sh = P.buildLaunch({ kind: 'script', dir: '/srv', file: '/srv/start.sh', args: ['-a', 'b c'] }, { platform: 'linux' })
  assert.deepEqual([sh.cmd, sh.args, sh.cwd], ['/bin/sh', ['/srv/start.sh', '-a', 'b c'], '/srv'])
  const bat = P.buildLaunch({ kind: 'script', dir: 'C:\\srv', file: 'C:\\srv dir\\start.bat', args: ['-w', 'Mi "mundo"'] }, { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } })
  assert.equal(bat.cmd, 'C:\\Windows\\System32\\cmd.exe'); assert.equal(bat.verbatim, true)
  assert.deepEqual(bat.args, ['/d', '/s', '/c', '"\"C:\\srv dir\\start.bat\" \"-w\" \"Mi mundo\""'])
  const exe = P.buildLaunch({ kind: 'exe', dir: '/srv', file: '/srv/TerrariaServer', args: ['-port', '7777'] })
  assert.deepEqual([exe.cmd, exe.args], ['/srv/TerrariaServer', ['-port', '7777']])
  assert.throws(() => P.buildLaunch({ kind: 'otra', dir: '/', file: '/x' }), /no se sabe arrancar/)
})

test('commandLine: la orden tal cual se le enseña a la persona', () => {
  assert.equal(P.commandLine({ kind: 'jar', file: '/srv/s.jar', args: ['nogui'] }), 'java -jar /srv/s.jar nogui')
  assert.equal(P.commandLine({ kind: 'exe', file: '/srv/mi juego', args: ['-w', 'a b'] }), '"/srv/mi juego" -w "a b"')
})
