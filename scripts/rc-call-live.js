'use strict'
/* global window, document, addEventListener */
// Prueba REAL de una llamada con control remoto en ESTE escritorio (Wayland o X11): abre dos instancias de la aplicación (Ana controla,
// Beto comparte la pantalla) sobre una DHT local (nada sale de este equipo), con micrófono y cámara falsos. Lo que enseña el sistema es
// REAL: el diálogo de compartir pantalla, el nuestro de «Permitir esta vez», el permiso de control del escritorio y la notificación con
// «Detener». Hace falta una persona delante para aceptarlos.
//   node scripts/rc-call-live.js [--parada]     (--parada: una segunda sesión que la persona corta con «Detener»)
// Para no provocar un bucle (el puntero inyectado pasando por encima de la ventana de Ana, que lo volvería a mandar), la ventana de Ana
// deja pasar el ratón (setIgnoreMouseEvents): sus eventos de la prueba van por el protocolo de depuración, no por el puntero real. (No se
// minimiza: una ventana oculta pausa el controlador, que suelta todo al ocultarse.) No se hacen clics ni se gira la rueda: solo se
// mueve el puntero y se pulsa una tecla inofensiva, y la tecla solo si la ventana de Beto tiene el foco.
const { spawn } = require('child_process')
const { startNet, launch, sleep, waitFor } = require('../test/lib')

const out = { pasos: {} }
const log = (...a) => console.log(...a)
const step = (n, v) => { out.pasos[n] = v; log(n + ':', JSON.stringify(v)) }
const notify = (title, body) => { try { spawn('notify-send', ['-u', 'critical', title, body], { stdio: 'ignore' }).on('error', () => {}) } catch {} }
const count = (p, sel) => p.page.locator(sel).count()
const logs = { Ana: '', Beto: '' } // lo que escriben por consola las dos aplicaciones (el control remoto cuenta ahí por qué empieza o no)
const spy = (p) => { for (const f of ['stdout', 'stderr']) p.app.process()[f]?.on('data', (d) => { logs[p.name] = (logs[p.name] + d).slice(-6000) }) }
const toasts = (p) => p.page.locator('.toast').allTextContents().catch(() => [])

;(async () => {
  const net = await startNet()
  const apps = []
  try {
    notify('HumbleChat · prueba de llamada real', 'Se abren dos ventanas (Ana y Beto). Te pediré aceptar tres permisos: sigue los avisos.')
    const ana = await launch(net, 'Ana', { size: [940, 600] }); apps.push(ana)
    // Beto SIN medios falsos: HUMBLECHAT_FAKE_MEDIA también falsea la captura de pantalla (no sale el portal y siempre da el tamaño pedido).
    // Así la captura es la real del escritorio; el micrófono real se silencia nada más entrar en la llamada.
    const beto = await launch(net, 'Beto', { size: [940, 600], fakeMedia: false }); apps.push(beto)
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2 && (await count(beto, '.member:not(.offline)')) === 2, 60000, 'Ana y Beto se ven')
    spy(ana); spy(beto)
    for (const p of [ana, beto]) await p.page.locator('.vch .ch', { hasText: 'General' }).click({ force: true })
    await waitFor(async () => (await count(ana, '.vuser')) === 2, 30000, 'los dos en la llamada')
    for (const p of [ana, beto]) await p.page.locator('.round[aria-label^="Silenciar"]').first().click({ force: true }).catch(() => {}) // nadie habla: sin acoples
    step('llamada', { ok: true, microsApagados: [await count(ana, '.round.off'), await count(beto, '.round.off')] })

    // Observadores en las dos ventanas: qué recibe de verdad cada una
    for (const p of [ana, beto]) {
      await p.page.evaluate(() => {
        window.__ev = []
        addEventListener('mousemove', (e) => window.__ev.push(['m', e.clientX, e.clientY]), true)
        addEventListener('keydown', (e) => window.__ev.push(['k', e.code]), true)
      })
    }
    const eventos = (p, kind) => p.page.evaluate((k) => window.__ev.filter((e) => e[0] === k), kind)

    // Qué pide y qué devuelve de verdad el sistema al compartir (para saber por qué se concede o no el control)
    await beto.page.evaluate(() => {
      const md = navigator.mediaDevices; const orig = md.getDisplayMedia.bind(md)
      md.getDisplayMedia = async (c) => {
        const t0 = performance.now(); const s = await orig(c); const t = s.getVideoTracks()[0]
        window.__dm = { pedido: c && c.video, recibido: [t.getSettings()], etiqueta: t.label, tardoMs: Math.round(performance.now() - t0) }
        const v = document.createElement('video'); v.muted = true; v.srcObject = s
        v.onloadedmetadata = v.onresize = () => { window.__dm.real = [v.videoWidth, v.videoHeight] }
        v.play().catch(() => {}); window.__dmv = v
        return s
      }
    })
    // 1) Beto comparte la pantalla (el sistema pregunta qué)
    notify('HumbleChat · permiso 1 de 3', process.argv.includes('--ventana') ? 'Esta vez elige UNA VENTANA (no el monitor) y pulsa Compartir.' : 'Elige el MONITOR entero (pestaña Pantalla) y pulsa Compartir.')
    await beto.page.locator('.round[aria-label="Compartir pantalla"]').click({ force: true })
    const cont = beto.page.locator('.btn.brand', { hasText: 'Continuar' })
    if (await cont.count() || await beto.page.waitForSelector('.btn.brand', { timeout: 10000 }).then(() => true, () => false)) await cont.click({ force: true })
    await waitFor(async () => (await count(beto, '.round.on')) === 1, 180000, 'Beto comparte la pantalla')
    await waitFor(async () => (await count(ana, '.tile-watch')) > 0, 30000, 'Ana ve el botón de ver')
    await ana.page.locator('.tile-watch').click({ force: true })
    await waitFor(() => ana.page.evaluate(() => { const v = document.querySelector('.theater video'); return !!v && v.videoWidth > 0 }), 60000, 'Ana recibe la pantalla')
    step('compartir', { ok: true })
    if (process.argv.includes('--captura')) { // solo medir qué entrega el sistema (sin pedir control)
      await sleep(2500)
      const dm = await beto.page.evaluate(() => ({ ...window.__dm, ahora: window.__dmv && [window.__dmv.videoWidth, window.__dmv.videoHeight] }))
      const ozone = require('child_process').execSync("ps -eo args | grep -o -- '--ozone-platform=[a-z]*' | sort | uniq -c || true", { encoding: 'utf8' }).trim()
      step('captura', { ...dm, ozone, pantallas: await beto.app.evaluate(({ screen }) => screen.getAllDisplays().map((x) => ({ w: x.bounds.width, h: x.bounds.height, f: x.scaleFactor }))) })
      out.ok = true
      return
    }

    // 2) ¿Sale «Pedir control»? (aquí se jugaba que en Wayland saliera: Chromium llama «ventana» a toda captura)
    const sale = await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 20000, 'aparece «Pedir control»').then(() => true, () => false)
    const diag = await beto.page.evaluate(() => window.humble.diag()).catch(() => null)
    step('boton_pedir_control', { ok: sale, diagnostico: diag?.rc || null })
    if (!sale) {
      const dm = await beto.page.evaluate(() => window.__dm || null)
      const pantallas = await beto.app.evaluate(({ screen }) => screen.getAllDisplays().map((x) => ({ w: x.bounds.width, h: x.bounds.height, f: x.scaleFactor })))
      const set = dm && dm.recibido && dm.recibido[0]
      const respuesta = set ? await beto.page.evaluate((v) => window.humble.rcShare(true, null, v), { w: set.width, h: set.height }) : null
      step('porque_no_hay_boton', { capturaPedida: dm && dm.pedido, capturaRecibida: dm && dm.recibido, capturaReal: dm && dm.real, etiqueta: dm && dm.etiqueta, pantallas, respuestaDeRcShare: respuesta })
      throw new Error('no aparece «Pedir control»')
    }

    // Quien comparte tiene 30 s para pulsar «Permitir esta vez»: si no llega, la petición caduca (y cuenta como rechazo: dos intentos como mucho).
    const sesion = async (n) => {
      const t0 = Date.now()
      const intentos = []
      for (let intento = 1; intento <= 2; intento++) {
        notify(`HumbleChat · AHORA (sesión ${n}, intento ${intento})`, 'Tienes 30 s: pulsa «Permitir esta vez» en el aviso de HumbleChat y, después, acepta el permiso de control del escritorio.')
        await ana.page.locator('.theater-video').hover({ force: true })
        await ana.page.locator('.rc-ask').click({ force: true })
        await sleep(1500)
        const fin = await waitFor(async () => (await count(ana, '.rc-release')) === 1 || (await count(ana, '.rc-ask')) === 1, 100000, 'respuesta').then(() => true, () => false)
        if (await count(ana, '.rc-release') === 1) return { ms: Date.now() - t0, intentos }
        intentos.push({ intento, terminoLaPeticion: fin, avisosDeAna: await toasts(ana) })
        step(`sesion${n}_intento${intento}_fallido`, { avisosDeAna: await toasts(ana), logDeBeto: logs.Beto.split('\n').filter((l) => /rc|control/i.test(l)).slice(-6) })
        await sleep(1500)
      }
      throw new Error(`no se concedió el control (${JSON.stringify(intentos)})`)
    }

    const { ms } = await sesion(1)
    const ventanas = beto.app.windows().filter((w) => /rcbanner\.html/.test(w.url()))
    step('control_concedido', { ok: true, tardoMs: ms, avisoRojo: ventanas.length === 1, franjaEnBeto: (await count(beto, '.rc-host')) === 1 })

    // 3) La ventana de Ana deja pasar el ratón (sin bucle) y Ana mueve el puntero sobre el vídeo de la pantalla de Beto
    await ana.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setIgnoreMouseEvents(true))
    await beto.app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows().find((x) => !/rcbanner/.test(x.webContents.getURL())); w?.focus() }).catch(() => {})
    await sleep(1200)
    const box = await ana.page.evaluate(() => { const v = document.querySelector('.theater video'); const r = v.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, vw: v.videoWidth, vh: v.videoHeight } })
    const k = Math.min(box.w / box.vw, box.h / box.vh); const cw = box.vw * k; const ch = box.vh * k
    const at = (nx, ny) => [box.x + (box.w - cw) / 2 + cw * nx, box.y + (box.h - ch) / 2 + ch * ny]
    const medidas = []
    for (const [nx, ny] of [[0.5, 0.5], [0.55, 0.56], [0.45, 0.44], [0.5, 0.5]]) {
      const antes = (await eventos(beto, 'm')).length
      await ana.page.mouse.move(...at(nx - 0.04, ny - 0.04)) // un paso previo para que siempre haya un movimiento nuevo
      await sleep(250)
      await ana.page.mouse.move(...at(nx, ny))
      await sleep(600)
      const m = await eventos(beto, 'm')
      medidas.push({ nx, ny, eventosNuevos: m.length - antes, ultimo: m.length > antes ? m.at(-1).slice(1).map(Math.round) : null })
    }
    const vistos = medidas.filter((m) => m.ultimo)
    let consistente = null
    if (vistos.length >= 2) { // diferencias entre puntos: esperadas = Δ normalizado × (1919, 1079)
      const a = vistos[0]; const b = vistos[1]
      const esperado = [Math.round((b.nx - a.nx) * 1919), Math.round((b.ny - a.ny) * 1079)]
      const real = [b.ultimo[0] - a.ultimo[0], b.ultimo[1] - a.ultimo[1]]
      consistente = { esperado, real, ok: Math.abs(esperado[0] - real[0]) <= 3 && Math.abs(esperado[1] - real[1]) <= 3 }
    }
    step('movimiento_en_la_llamada', { medidas, consistente, nota: vistos.length ? '' : 'la ventana de Beto no estaba bajo el puntero: no se pudo observar (no es un fallo)' })

    // 4) Una tecla inofensiva, solo si Beto tiene el foco
    const foco = await beto.page.evaluate(() => document.hasFocus())
    if (foco) {
      await ana.page.keyboard.press('ShiftLeft')
      await sleep(500)
      const ks = await eventos(beto, 'k')
      step('tecla_en_la_llamada', { ok: ks.some((e) => e[1] === 'ShiftLeft'), recibidas: ks.map((e) => e[1]) })
    } else step('tecla_en_la_llamada', { ok: null, nota: 'la ventana de Beto no tenía el foco: no se pulsó nada' })

    // 5) Ana suelta el control con el atajo y todo se recoge
    await ana.page.keyboard.press('Control+Alt+Shift+Escape')
    await waitFor(async () => (await count(ana, '.rc-release')) === 0 && (await count(beto, '.rc-host')) === 0, 20000, 'se recoge todo')
    await sleep(800)
    step('soltar_con_atajo', { ok: true, avisoRetirado: beto.app.windows().filter((w) => /rcbanner\.html/.test(w.url())).length === 0 })

    // 6) Opcional: una sesión que corta la persona con «Detener» (notificación, aviso rojo o indicador del escritorio)
    if (process.argv.includes('--parada')) {
      await ana.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setIgnoreMouseEvents(false)).catch(() => {})
      await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 30000, 'el botón vuelve')
      await sesion(2)
      notify('HumbleChat · prueba de parada', 'AHORA corta el control tú: botón «Detener» de esta notificación, del aviso rojo o del indicador de GNOME. Tienes 3 minutos.')
      const t0 = Date.now()
      const cortado = await waitFor(async () => (await count(ana, '.rc-release')) === 0, 180000, 'la persona corta').then(() => true, () => false)
      const toasts = await ana.page.locator('.toast').allTextContents().catch(() => [])
      step('parada_por_la_persona', { cortado, tardoMs: Date.now() - t0, loQueVioAna: toasts.slice(-2) })
      if (!cortado) await ana.page.keyboard.press('Control+Alt+Shift+Escape')
    }
    out.ok = true
  } catch (e) {
    out.error = String(e.message || e)
    log('ERROR:', out.error)
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
    log('RESULTADO ' + JSON.stringify(out))
    process.exit(out.ok ? 0 : 1)
  }
})()
