'use strict'
/* global document, window, MutationObserver */
// Prueba REAL de «Jugar juntos» en ESTE escritorio (Wayland o X11): abre dos instancias de Pchat (Ana aloja, Beto usa) sobre una DHT
// local (nada sale de este equipo), con un servicio TCP de eco real, y comparte un puerto con el diálogo NATIVO del sistema (el de
// verdad: hace falta una persona delante que pulse «Compartir»; la prueba espera hasta 10 min y avisa con una notificación).
// Registra las opciones con las que se abrió el diálogo y lo que contestó la persona, y deja capturas de lo que se ve.
//   node scripts/ports-ui-live.js [--capturas=<carpeta>]
const fs = require('fs')
const net = require('net')
const path = require('path')
const { spawn } = require('child_process')
const { startNet, launch, sleep, waitFor } = require('../test/lib')

const arg = (n) => (process.argv.find((a) => a.startsWith('--' + n + '=')) || '').split('=')[1]
const OUT = arg('capturas') || path.join(process.cwd(), 'live-shots')
fs.mkdirSync(OUT, { recursive: true })
const t0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s]`, ...a)
const notify = (title, body) => { try { spawn('notify-send', ['-u', 'critical', title, body], { stdio: 'ignore' }).on('error', () => {}) } catch {} }
const count = (p, sel) => p.page.locator(sel).count()
const results = []
const check = (name, ok, extra = '') => { results.push([name, ok]); log(ok ? '✔' : '✘', name, extra) }
// Las ventanas de las pruebas nacen ocultas y una ventana oculta no se pinta (ni capturePage ni page.screenshot responden, medido en un
// GNOME real): antes de la primera captura de cada una se enseña (show) y a partir de ahí se captura con capturePage
const shot = async (p, name) => {
  try {
    const b64 = await Promise.race([
      p.app.evaluate(async ({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && /index\.html/.test(x.webContents.getURL())) || BrowserWindow.getAllWindows()[0]
        if (!w.isVisible()) w.show()
        return (await w.webContents.capturePage()).toPNG().toString('base64')
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('tiempo agotado')), 8000))
    ])
    fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(b64, 'base64')); log('captura', name + '.png')
  } catch (e) { log('(sin captura de ' + name + ': ' + e.message.split('\n')[0] + ')') }
}
// Los avisos duran 5 s: se anotan en cuanto salen para no perderlos si la prueba está ocupada con otra cosa
const recordToasts = (p) => p.page.evaluate(() => {
  window.__toasts = window.__toasts || []
  const add = (n) => { if (n.nodeType === 1 && n.classList.contains('toast')) window.__toasts.push(n.textContent) }
  document.querySelectorAll('.toast').forEach(add)
  new MutationObserver((ms) => { for (const m of ms) m.addedNodes.forEach(add) }).observe(document.body, { childList: true, subtree: true })
})
const toasts = (p) => p.page.evaluate(() => window.__toasts || [])

;(async () => {
  const netw = await startNet()
  const apps = []
  const echo = net.createServer((s) => s.pipe(s))
  await new Promise((r) => echo.listen(0, '127.0.0.1', r))
  const port = echo.address().port
  try {
    notify('Pchat · prueba de «Jugar juntos»', 'Se abren dos ventanas (Ana y Beto). En un momento saldrá un aviso del sistema: pulsa «Compartir».')
    const ana = await launch(netw, 'Ana', { size: [1000, 720] }); apps.push(ana)
    const beto = await launch(netw, 'Beto', { size: [1000, 720] }); apps.push(beto)
    await recordToasts(ana); await recordToasts(beto)
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2 && (await count(beto, '.member:not(.offline)')) === 2, 60000, 'Ana y Beto se ven')
    log(`servicio de eco real en 127.0.0.1:${port}`)

    // Se registra con qué opciones abre Electron el diálogo REAL (y lo que contesta la persona) sin cambiar su comportamiento
    await ana.app.evaluate(({ dialog }) => {
      const orig = dialog.showMessageBox.bind(dialog)
      globalThis.__dlg = []
      dialog.showMessageBox = async (...args) => {
        const opts = args[args.length - 1]
        const rec = { opts: { ...opts, signal: undefined } }
        globalThis.__dlg.push(rec)
        const r = await orig(...args)
        rec.answer = r
        return r
      }
    })

    // 1) Ana abre «Jugar juntos» y se ve
    await ana.page.locator('.sb-header').click({ force: true })
    await ana.page.locator('.ctx-item', { hasText: 'Jugar juntos' }).click({ force: true })
    await ana.page.waitForSelector('[data-ports-modal]')
    await waitFor(async () => /Lo mejor es que/.test((await ana.page.locator('.hostpick-verdict').textContent().catch(() => '')) || ''), 90000, 'recomendación de quién aloja')
    check('«Quién debería alojar» recomienda con las latencias medidas', true, (await ana.page.locator('.hostpick-verdict').textContent()).trim())
    await shot(ana, '1-ana-jugar-juntos')

    // 2) Ana comparte el puerto: sale el diálogo NATIVO
    await ana.page.locator('summary', { hasText: 'Compartir un puerto nuevo' }).click({ force: true }).catch(() => {})
    await ana.page.fill('[data-f=name]', 'Eco de prueba')
    await ana.page.fill('[data-f=port]', String(port))
    await ana.page.locator('[data-who]', { hasText: 'Beto' }).click({ force: true })
    notify('Pchat · TU TURNO', 'Pulsa «Compartir» en el aviso del sistema (la ventana de Ana).')
    log('esperando a que la persona pulse «Compartir» en el diálogo del sistema (hasta 10 min)…')
    await ana.page.locator('[data-go=share]').click({ force: true })
    await waitFor(async () => (await ana.app.evaluate(() => globalThis.__dlg.length)) > 0, 20000, 'el diálogo del sistema se abre')
    const d = (await ana.app.evaluate(() => globalThis.__dlg))[0].opts
    check('el diálogo real se abre como un aviso con «Cancelar» por defecto', d.type === 'warning' && d.defaultId === 1 && d.cancelId === 1 && d.buttons[0] === 'Compartir', JSON.stringify({ type: d.type, buttons: d.buttons, defaultId: d.defaultId, checkbox: d.checkboxLabel || null }))
    await waitFor(async () => (await ana.app.evaluate(() => globalThis.__dlg[0].answer)) !== undefined, 600000, 'que la persona conteste al diálogo')
    const ans = (await ana.app.evaluate(() => globalThis.__dlg))[0].answer
    log('la persona contestó:', JSON.stringify(ans))
    if (ans.response !== 0) { check('la persona aceptó compartir (si cancelaste a propósito, es lo esperado)', false, 'se canceló'); throw new Error('cancelado por la persona') }
    await waitFor(async () => (await count(ana, '[data-share]')) === 1, 20000, 'tarjeta de lo compartido')
    check('con el diálogo real aceptado, el puerto queda compartido', true)
    await shot(ana, '2-ana-compartiendo')

    // 3) Beto lo ve y lo usa; se conecta un cliente real por el túnel
    await waitFor(async () => (await toasts(beto)).some((t) => /Ana comparte «Eco de prueba»/.test(t)), 30000, 'Beto recibe la oferta')
    await beto.page.locator('.sb-header').click({ force: true })
    await beto.page.locator('.ctx-item', { hasText: 'Jugar juntos' }).click({ force: true })
    await beto.page.waitForSelector('[data-ports-modal]')
    await beto.page.locator('[data-use]').click({ force: true })
    await waitFor(async () => (await count(beto, '.ports-addr code')) === 1, 20000, 'dirección local')
    const addr = (await beto.page.locator('.ports-addr code').textContent()).trim()
    const local = Number(addr.split(':')[1])
    const echoed = await new Promise((resolve, reject) => { const s = net.connect({ host: '127.0.0.1', port: local }); const to = setTimeout(() => { s.destroy(); reject(new Error('sin respuesta')) }, 15000); s.on('data', (x) => { clearTimeout(to); s.destroy(); resolve(x.toString()) }); s.on('error', reject); s.write('hola desde el túnel real') })
    check('un cliente TCP real, por la dirección que enseña Beto, llega al servicio y vuelve', echoed === 'hola desde el túnel real', addr)
    await sleep(500)
    await shot(beto, '3-beto-usando')
    await waitFor(async () => (await toasts(ana)).some((t) => /Beto se ha conectado/.test(t)), 15000, 'aviso de conexión').then(() => check('Ana recibe el aviso de que Beto se conectó', true), () => check('Ana recibe el aviso de que Beto se conectó', false))

    // 4) Ana deja de compartir
    await ana.page.locator('[data-stop]').click({ force: true })
    await waitFor(async () => (await count(beto, '[data-offer]')) === 0, 20000, 'la oferta desaparece').then(() => check('«Dejar de compartir» retira la oferta de Beto', true), () => check('«Dejar de compartir» retira la oferta de Beto', false))
  } catch (e) {
    check('la prueba terminó sin errores', false, e.message)
  } finally {
    echo.close()
    for (const p of apps) await p.app.close().catch(() => {})
    await netw.testnet.destroy().catch(() => {})
  }
  const bad = results.filter(([, ok]) => !ok)
  console.log(`\n${results.length - bad.length} de ${results.length} comprobaciones correctas${bad.length ? ' · FALLAN: ' + bad.map(([n]) => n).join('; ') : ''}`)
  process.exit(bad.length ? 1 : 0)
})()
