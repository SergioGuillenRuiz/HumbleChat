#!/usr/bin/env node
// Verificación única del proyecto (la usan el CI, los hooks de Claude y las personas).
//   npm run verify          todo (Linux: núcleo, humo, e2e, e2e2 · Windows: núcleo, humo, contenido)
//   npm run verify:quick    núcleo + prueba de humo (~15 s)
// Sin pantalla en Linux se relanza cada paso con xvfb-run. Sale con código distinto de 0 si algo falla.
'use strict'
const path = require('path')

const quick = process.argv.includes('--quick')
const win = process.platform === 'win32'
const linux = process.platform === 'linux'
const needXvfb = linux && !process.env.DISPLAY
const root = path.join(__dirname, '..')

const steps = [
  { name: 'Lint', cmd: ['npm', 'run', 'lint'], gui: false },
  { name: 'Núcleo P2P', cmd: ['npm', 'test'], gui: false },
  { name: 'Prueba de humo', cmd: ['npm', 'run', 'test:smoke'], gui: true },
  { name: 'Bloqueo por versión obsoleta', cmd: ['npm', 'run', 'test:gate'], gui: true },
]
if (!quick) {
  if (linux) {
    steps.push({ name: 'Control remoto: inyección real en X11', cmd: ['node', '--test', 'test/rc.x11.js'], gui: true })
    steps.push({ name: 'Interfaz completa, 3 instancias', cmd: ['npm', 'run', 'test:e2e'], gui: true })
    // El e2e2 completo supera el tope de 12 min por paso: se reparte en cuatro (los mismos bloques que `npm run test:e2e2`)
    steps.push({ name: 'Contenido, audio y voz con relé y túnel', cmd: ['node', 'test/e2e2.js', 'contenido,sistema,tunel,salas,gobierno,cifrado'], gui: true })
    steps.push({ name: 'Envío, copia, calidad y control remoto', cmd: ['node', 'test/e2e2.js', 'envio,copia,calidad,control'], gui: true })
    steps.push({ name: 'Jugar juntos, recuperación, exportar, utilidades y música', cmd: ['node', 'test/e2e2.js', 'puertos,recuperacion,exportar,afk,utilidades,superposicion,musica,musica-watch'], gui: true })
    steps.push({ name: 'Servidores de juego propios, su panel y el alojamiento rotativo', cmd: ['node', 'test/e2e2.js', 'servidores,alojamiento'], gui: true })
  } else {
    steps.push({ name: 'Contenido de la interfaz', cmd: ['node', 'test/e2e2.js', 'contenido'], gui: true })
    steps.push({ name: 'Voz y cámara por el túnel P2P', cmd: ['node', 'test/e2e2.js', 'tunel'], gui: true })
    steps.push({ name: 'Varias salas', cmd: ['node', 'test/e2e2.js', 'salas'], gui: true })
    steps.push({ name: 'Votaciones de la sala', cmd: ['node', 'test/e2e2.js', 'gobierno'], gui: true })
    steps.push({ name: 'Cifrado en reposo (llavero del sistema)', cmd: ['node', 'test/e2e2.js', 'cifrado'], gui: true })
    steps.push({ name: 'Envío directo de archivos grandes', cmd: ['node', 'test/e2e2.js', 'envio'], gui: true })
    steps.push({ name: 'Copia de seguridad de la cuenta', cmd: ['node', 'test/e2e2.js', 'copia'], gui: true })
    steps.push({ name: 'Calidad adaptativa de voz y pantalla', cmd: ['node', 'test/e2e2.js', 'calidad'], gui: true })
    steps.push({ name: 'Control remoto de pantalla (inyector grabador)', cmd: ['node', 'test/e2e2.js', 'control'], gui: true })
    steps.push({ name: 'Control remoto: inyector real de Windows', cmd: ['node', '--test', 'test/rc.win.real.js'], gui: true })
    steps.push({ name: 'Jugar juntos (puertos compartidos)', cmd: ['node', 'test/e2e2.js', 'puertos'], gui: true })
    steps.push({ name: 'Servidores de juego propios y su panel de administración', cmd: ['node', 'test/e2e2.js', 'servidores'], gui: true })
    steps.push({ name: 'Alojamiento rotativo de servidores', cmd: ['node', 'test/e2e2.js', 'alojamiento'], gui: true })
    steps.push({ name: 'Recuperar la cuenta con amigos', cmd: ['node', 'test/e2e2.js', 'recuperacion'], gui: true })
    steps.push({ name: 'Exportar el historial', cmd: ['node', 'test/e2e2.js', 'exportar'], gui: true })
    steps.push({ name: 'Inactividad en llamada', cmd: ['node', 'test/e2e2.js', 'afk'], gui: true })
    steps.push({ name: 'Utilidades de la llamada', cmd: ['node', 'test/e2e2.js', 'utilidades'], gui: true })
    steps.push({ name: 'Superposición de quién habla', cmd: ['node', 'test/e2e2.js', 'superposicion'], gui: true })
    steps.push({ name: 'Escuchar juntos (música, reproductor incrustado)', cmd: ['node', 'test/e2e2.js', 'musica'], gui: true })
    steps.push({ name: 'Escuchar juntos (música, motor de producción)', cmd: ['node', 'test/e2e2.js', 'musica-watch'], gui: true })
  }
}

// Cada paso se emite en directo y se guarda en test-results/ (el CI lo sube como artefacto si algo falla).
const fs = require('fs')
const { spawn } = require('child_process')
const outDir = path.join(root, 'test-results')
fs.mkdirSync(outDir, { recursive: true })

// Un paso colgado no debe dejar el CI esperando horas: pasado el límite se mata (con todo lo que haya lanzado) y cuenta como fallo.
const STEP_MS = Number(process.env.VERIFY_STEP_MS) || 12 * 60 * 1000

function killTree(child) {
  try {
    if (win) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(-child.pid, 'SIGKILL')
  } catch {}
}

function run(cmd, args, file) {
  return new Promise((resolve) => {
    const log = fs.createWriteStream(file)
    const child = spawn(cmd, args, { cwd: root, shell: win, stdio: ['ignore', 'pipe', 'pipe'], detached: !win })
    const tee = (chunk, out) => { out.write(chunk); log.write(chunk) }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      tee(`\n[verify] el paso lleva más de ${Math.round(STEP_MS / 60000)} min sin terminar: se interrumpe (parece un cuelgue)\n`, process.stderr)
      killTree(child)
    }, STEP_MS)
    child.stdout.on('data', (c) => tee(c, process.stdout))
    child.stderr.on('data', (c) => tee(c, process.stderr))
    child.on('error', (e) => { clearTimeout(timer); tee(`No se pudo ejecutar ${cmd}: ${e.message}\n`, process.stderr); log.end(); resolve(1) })
    child.on('close', (code) => { clearTimeout(timer); log.end(() => resolve(timedOut ? 124 : code)) })
  })
}

;(async () => {
  const results = []
  for (const [i, s] of steps.entries()) {
    let [cmd, ...args] = s.cmd
    if (s.gui && needXvfb) { args = ['-a', '-s', '-screen 0 1920x1080x24', cmd, ...args]; cmd = 'xvfb-run' }
    const t = Date.now()
    console.log(`\n=== ${s.name} ===`)
    const code = await run(cmd, args, path.join(outDir, `${i + 1}-${s.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '_')}.log`))
    results.push({ name: s.name, ok: code === 0, secs: Math.round((Date.now() - t) / 1000) })
    if (code !== 0) break // el primer fallo basta: el resto depende de lo anterior
  }

  console.log('\n--- Resumen ---')
  for (const r of results) console.log(`${r.ok ? 'OK   ' : 'FALLO'} ${r.name} (${r.secs}s)`)
  const failed = results.some((r) => !r.ok)
  console.log(failed ? 'VERIFY FALLO' : 'VERIFY OK')
  process.exit(failed ? 1 : 0)
})()
