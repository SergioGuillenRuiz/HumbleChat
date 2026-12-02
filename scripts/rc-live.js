'use strict'
// Prueba REAL del control remoto en Wayland contra el escritorio de verdad (GNOME): lanza una ventana de observación, abre una sesión del
// portal (el sistema enseña SU diálogo: hay que aceptarlo), mueve el puntero, pulsa, gira la rueda y escribe SOLO sobre esa ventana y
// comprueba qué recibe. Antes de cada paso peligroso (clics, rueda, teclas) comprueba que el puntero está dentro de la ventana de
// observación y, para el teclado, que la ventana tiene el foco: si no, no lo hace.
//   node scripts/rc-live.js            solo consulta (no abre nada)
//   node scripts/rc-live.js --live [--espera=SEGUNDOS]   prueba completa (espera por defecto: 120 s a que se acepte el permiso) (hace falta un escritorio Wayland con GTK4 de Python y aceptar el permiso del sistema)
const { spawn } = require('child_process')
const path = require('path')
let portal
try { portal = require('./portal') } catch { portal = require('../src/main/inject/portal') } // suelto (copiado con dbus.js y portal.js) o dentro del repositorio

const out = { env: { session: process.env.XDG_SESSION_TYPE, desktop: process.env.XDG_CURRENT_DESKTOP, wayland: process.env.WAYLAND_DISPLAY }, steps: {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(...a)

;(async () => {
  out.probe = await portal.probe(process.env)
  log('probe:', JSON.stringify(out.probe))
  if (!process.argv.includes('--live')) return log(JSON.stringify(out))
  if (!out.probe.ok) return log('el portal no sirve: ' + out.probe.reason)

  const espera = Number((process.argv.find((a) => a.startsWith('--espera=')) || '').slice(9)) || 120
  const events = []
  const obs = spawn('python3', [path.join(__dirname, require('fs').existsSync(path.join(__dirname, 'rc-gtkprobe.py')) ? 'rc-gtkprobe.py' : 'gtkprobe.py'), String(espera + 120)], { stdio: ['ignore', 'pipe', 'inherit'] })
  let buf = ''
  obs.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { events.push({ t: Date.now(), ...JSON.parse(l) }) } catch {} } })
  const until = async (fn, ms, what) => { const t = Date.now(); while (Date.now() - t < ms) { const r = fn(); if (r) return r; await sleep(40) } throw new Error('no llegó: ' + what) }
  const since = (t0, e) => events.filter((x) => x.t >= t0 && x.e === e)
  const inj = new portal.PortalInjector({ env: process.env, stepMs: espera * 1000 })
  try {
    await until(() => events.find((e) => e.e === 'ready'), 15000, 'ventana de observación')
    out.window = events.find((e) => e.e === 'ready')
    log('ventana de observación lista:', JSON.stringify(out.window))
    log(`>>> AHORA: GNOME te va a enseñar un permiso de «control remoto / compartir pantalla». Acéptalo (tienes ${espera} s) <<<`)
    try { spawn('notify-send', ['-u', 'critical', 'HumbleChat · prueba del control remoto', `Acepta el permiso de compartir pantalla y control que te va a enseñar GNOME (tienes ${espera} s).`], { stdio: 'ignore' }).on('error', () => {}) } catch {}
    const t0 = Date.now()
    await inj.init()
    out.steps.sesion = { ok: true, tardoMs: Date.now() - t0, monitor: inj.geometry() }
    log('sesión concedida:', JSON.stringify(out.steps.sesion))
    const g = inj.geometry()

    // 1) Movimiento: al centro del monitor y a varios desplazamientos; se comprueba lo que ve la ventana.
    //    Cada medida va precedida de un movimiento aparte (para que siempre haya un evento nuevo) y se repite si algo la estropea
    //    (por ejemplo, la mano de la persona rozando el ratón de verdad).
    try { spawn('notify-send', ['HumbleChat · prueba del control remoto', 'No toques el ratón ni el teclado durante unos 20 segundos.'], { stdio: 'ignore' }).on('error', () => {}) } catch {}
    await sleep(6000) // tiempo para soltar el ratón tras aceptar el permiso
    inj.moveTo(g.w / 2, g.h / 2)
    const enter = await until(() => events.find((e) => e.e === 'enter' || e.e === 'motion'), 5000, 'el puntero entra en la ventana').catch((e) => { out.steps.entrada = { ok: false, motivo: e.message }; return null })
    if (!enter) throw new Error('el puntero no llegó a la ventana de observación: no se sigue (sin clics ni teclas)')
    await sleep(600)
    const measure = async (dx, dy) => {
      inj.moveTo(g.w / 2 + dx + 40, g.h / 2 + dy + 40); await sleep(150)
      const tm = Date.now()
      inj.moveTo(g.w / 2 + dx, g.h / 2 + dy); await sleep(400)
      const m = since(tm, 'motion').pop()
      return m ? { x: Math.round(m.x), y: Math.round(m.y) } : null
    }
    // Una medida solo vale si dos seguidas coinciden (si la persona toca el ratón de verdad, no coinciden y se repite)
    const stable = async (dx, dy) => {
      for (let i = 0; i < 6; i++) {
        const a = await measure(dx, dy); const b = await measure(dx, dy)
        if (a && b && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1) return b
      }
      return null
    }
    const base = await stable(0, 0)
    const pts = []
    for (const [dx, dy] of [[100, 0], [100, 60], [-100, -60], [200, 100], [0, 0]]) {
      const visto = await stable(dx, dy)
      const bien = !!base && !!visto && Math.abs(visto.x - base.x - dx) <= 2 && Math.abs(visto.y - base.y - dy) <= 2
      pts.push({ dx, dy, visto, ok: bien })
    }
    out.steps.movimiento = { base, puntos: pts, ok: !!base && pts.every((p) => p.ok) }
    log('movimiento:', JSON.stringify(out.steps.movimiento))
    if (!out.steps.movimiento.ok) throw new Error('el movimiento no coincide: no se sigue')

    // 2) Botones (izquierdo, central, derecho)
    const btn = []
    for (const [b, gtk] of [[0, 1], [1, 2], [2, 3]]) {
      const tm = Date.now()
      inj.button(b, true); await sleep(80); inj.button(b, false); await sleep(250)
      btn.push({ pedido: b, gtk, press: since(tm, 'press').map((e) => e.b), release: since(tm, 'release').map((e) => e.b) })
    }
    out.steps.botones = { detalle: btn, ok: btn.every((x) => x.press.includes(x.gtk) && x.release.includes(x.gtk)) }
    log('botones:', JSON.stringify(out.steps.botones))

    // 3) Rueda: abajo (dy>0), arriba, derecha, izquierda
    const wh = []
    for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
      const tm = Date.now()
      inj.wheel(dx, dy); await sleep(350)
      const s = since(tm, 'scroll')
      wh.push({ pedido: [dx, dy], visto: s.map((e) => [e.dx, e.dy]) })
    }
    const sgn = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0)
    out.steps.rueda = { detalle: wh, ok: wh.every((w) => w.visto.length && sgn(w.visto.reduce((a, v) => a + v[1], 0)) === sgn(w.pedido[1]) && sgn(w.visto.reduce((a, v) => a + v[0], 0)) === sgn(w.pedido[0])) }
    log('rueda:', JSON.stringify(out.steps.rueda))

    // 4) Teclas: solo si la ventana tiene el foco
    const active = [...events].reverse().find((e) => e.e === 'active')
    if (active && active.v) {
      const KEYS = { KeyA: 30, ShiftLeft: 42, Digit1: 2, ArrowLeft: 105 } // código de Linux (evdev); GTK da evdev + 8
      const ks = []
      for (const [name, evdev] of Object.entries(KEYS)) {
        const tm = Date.now()
        inj.key({ evdev }, true); await sleep(80); inj.key({ evdev }, false); await sleep(250)
        ks.push({ tecla: name, evdev, visto: since(tm, 'key').map((e) => [e.down, e.keyval, e.keycode]) })
      }
      out.steps.teclas = { detalle: ks, ok: ks.every((x) => x.visto.some((v) => v[0] === 1 && v[2] === x.evdev + 8) && x.visto.some((v) => v[0] === 0 && v[2] === x.evdev + 8)) }
    } else out.steps.teclas = { ok: null, motivo: 'la ventana de observación no tiene el foco: por seguridad no se escribe nada' }
    log('teclas:', JSON.stringify(out.steps.teclas))
  } catch (e) {
    out.error = String(e.message || e)
    log('ERROR:', out.error)
  } finally {
    try { inj.close() } catch {}
    await sleep(500)
    try { obs.kill() } catch {}
    log('RESULTADO ' + JSON.stringify(out))
  }
})()
