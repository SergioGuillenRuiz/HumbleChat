'use strict'
// Segunda tanda e2e (instancias reales de Electron sobre una DHT local): canales dinámicos, mensajes directos,
// archivos, avatares, vistas previas de enlaces, búsqueda y fijados; y la sala/código, avisos de versión,
// relé de voz, bandeja y audio del sistema.   xvfb-run -a node test/e2e2.js [contenido|sistema]
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { startNet, launch, sleep, waitFor, capturarFallo, vault, readRooms, readLog, readBlob } = require('./lib')
const { file: WAV } = require('./make-wav')
const { execSync } = require('child_process')
const { formatCode, fingerprint, parseCode } = require('../src/core/groupkey')

// Uno o varios bloques separados por comas (`contenido,tunel`); sin argumento, todos.
const only = new Set(String(process.argv[2] || '').split(',').map((x) => x.trim()).filter(Boolean))
const run = (name) => !only.size || only.has(name)
const count = (p, sel) => p.page.locator(sel).count()
const say = async (p, text) => { await p.page.fill('.composer textarea', text); await p.page.keyboard.press('Enter') }
let passed = 0
const ok = (msg) => { passed++; console.log('  ✔', msg) }
const tmpFile = (name, bytes) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-f-')), name); fs.writeFileSync(f, bytes); return f }
const everyone = (ps, fn) => Promise.all(ps.map(fn))
/**
 * Abre el diálogo de compartir pantalla. Bajo Xvfb, listar las pantallas a veces devuelve una lista VACÍA varias veces seguidas (cada
 * intento tarda unos 3 s y la aplicación reintenta 5 veces): entonces avisa «No se encontró ninguna pantalla» y no abre el diálogo.
 * Una persona volvería a pulsar; aquí también (hasta 4 veces), en vez de esperar 90 s a un diálogo que no va a salir.
 */
async function abrirCompartir(p) {
  for (let intento = 0; intento < 4; intento++) {
    if (await p.page.locator('.seg-item').count()) return
    await p.page.locator('.round[aria-label="Compartir pantalla"]').click({ timeout: 10000 })
    try { await p.page.waitForSelector('.seg-item', { timeout: 45000 }); return } catch { /* sin pantallas esta vez: otra vez */ }
  }
  throw new Error('el diálogo de compartir pantalla no se abrió tras 4 intentos')
}
const cancel = (e) => { throw e }

async function content() {
  const net = await startNet()
  // Servidor de pruebas con Open Graph (la app solo permite direcciones públicas salvo con esta variable de pruebas).
  let visits = 0
  const web = http.createServer((_q, r) => { visits++; r.setHeader('content-type', 'text/html; charset=utf-8'); r.end('<html><head><title>Receta de tortilla</title><meta property="og:description" content="La mejor tortilla de patatas"><meta property="og:site_name" content="Cocina Fácil"></head><body>hola</body></html>') })
  await new Promise((r) => web.listen(0, '127.0.0.1', r))
  const apps = []
  const spawn = async (name, env = {}) => { const p = await launch(net, name, { env: { HUMBLECHAT_TEST_PREVIEW: '1', ...env } }); apps.push(p); return p }
  try {
    const a = await spawn('Ana'); const b = await spawn('Beto'); const c = await spawn('Carla')
    const all = [a, b, c]
    for (const p of all) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 25000, p.name + ' ve a los 3')

    console.log('Canales dinámicos')
    await a.page.locator('.cat', { hasText: 'Canales de texto' }).hover()
    await a.page.locator('.cat-add').first().click()
    await a.page.fill('.modal input.text', 'Receta Ideas')
    await a.page.locator('.modal .btn.brand').click()
    for (const p of all) await waitFor(async () => (await count(p, '.ch .ch-name:text-is("receta-ideas")')) === 1, 10000, p.name + ' ve #receta-ideas')
    ok('Ana crea #receta-ideas (nombre normalizado) y los tres lo ven')
    await waitFor(async () => /receta-ideas/.test(await a.page.textContent('.header .h-title')), 5000, 'Ana abre el canal nuevo')
    await say(a, 'primer mensaje en el canal nuevo')
    await waitFor(async () => (await count(c, '.msg')) === 0, 2000, 'sin mensajes en general')
    await c.page.locator('.ch', { hasText: 'receta-ideas' }).click()
    await waitFor(async () => (await count(c, '.msg')) === 1, 10000, 'Carla lee el mensaje del canal nuevo')
    ok('se escribe y se lee en el canal nuevo')
    await b.page.locator('.cat', { hasText: 'Canales de voz' }).hover()
    await b.page.locator('.cat-add').nth(1).click()
    await b.page.locator('.kind', { hasText: 'Voz' }).waitFor()
    await b.page.fill('.modal input.text', 'Sala de estudio')
    await b.page.locator('.modal .btn.brand').click()
    for (const p of all) await waitFor(async () => (await count(p, '.vch .ch-name:text-is("Sala de estudio")')) === 1, 10000, p.name + ' ve la sala de voz')
    ok('Beto crea un canal de voz y aparece para todos')
    // renombrar con el engranaje y borrar con confirmación
    await c.page.locator('.ch', { hasText: 'receta-ideas' }).hover()
    await c.page.locator('.ch', { hasText: 'receta-ideas' }).locator('.ch-gear').click()
    await c.page.fill('.modal input.text', 'recetas')
    await c.page.locator('.modal .btn.brand').click()
    for (const p of all) await waitFor(async () => (await count(p, '.ch .ch-name:text-is("recetas")')) === 1, 10000, p.name + ' ve el renombrado')
    ok('Carla renombra el canal y se refleja en todos')
    await a.page.locator('.ch', { hasText: 'recetas' }).click({ button: 'right' })
    await a.page.locator('.ctxmenu', { hasText: 'Eliminar canal' }).locator('button', { hasText: 'Eliminar canal' }).click()
    await a.page.locator('.modal .btn.danger').click()
    for (const p of all) await waitFor(async () => (await count(p, '.ch .ch-name:text-is("recetas")')) === 0, 10000, p.name + ' ya no ve #recetas')
    await waitFor(async () => /general/.test(await a.page.textContent('.header .h-title')), 5000, 'Ana vuelve a #general')
    ok('al borrar el canal desaparece para todos y quien lo miraba pasa a #general')

    console.log('Búsqueda y fijados')
    await say(a, 'La reunión del viernes es a las diez')
    await say(b, 'Traigo las patatas para la tortilla')
    await say(c, 'Reunión cancelada, mejor el sábado')
    await waitFor(async () => (await count(a, '.msg')) === 3, 10000, 'Ana ve 3 mensajes')
    await a.page.fill('.h-search input', 'REUNION')
    await a.page.waitForSelector('.side-panel:not(.hidden) .sr')
    await waitFor(async () => (await count(a, '.sr')) === 2, 5000, '2 resultados')
    const titles = await a.page.locator('.sp-head b').textContent()
    if (!/2 resultados/.test(titles)) throw new Error('título del panel: ' + titles)
    const marks = await a.page.locator('.sr mark').allTextContents()
    if (!marks.length) throw new Error('sin resaltado')
    ok('buscar "REUNION" (sin acento ni mayúsculas) encuentra 2 mensajes y los resalta')
    await a.page.locator('.sr', { hasText: 'cancelada' }).click()
    await waitFor(() => a.page.evaluate(() => !!document.querySelector('.msg.flash')), 5000, 'salto al mensaje')
    ok('pulsar un resultado salta al mensaje y lo resalta')
    await a.page.locator('.hs-clear').click()
    await waitFor(async () => (await count(a, '.side-panel:not(.hidden)')) === 0, 3000, 'panel cerrado')
    // fijar con la barra del mensaje
    await b.page.locator('.msg', { hasText: 'patatas' }).hover()
    await b.page.locator('.msg', { hasText: 'patatas' }).locator('.m-actions .icon-btn[aria-label="Fijar mensaje"]').click()
    for (const p of all) await waitFor(async () => (await count(p, '.msg.pinned')) === 1, 10000, p.name + ' ve el mensaje fijado')
    await c.page.locator('.h-tools .icon-btn[aria-label="Mensajes fijados"]').click()
    await c.page.waitForSelector('.side-panel:not(.hidden) .sr')
    if (!/patatas/.test(await c.page.textContent('.side-panel .sr'))) throw new Error('el fijado no aparece en el panel')
    ok('fijar un mensaje lo marca para todos y aparece en el panel de fijados')
    await c.page.locator('.side-panel .sr .icon-btn').click()
    await waitFor(async () => (await count(c, '.side-panel .sr')) === 0, 5000, 'desfijado')
    await waitFor(async () => (await count(a, '.msg.pinned')) === 0, 10000, 'Ana ve el desfijado')
    ok('quitar el fijado desde el panel se replica')
    await c.page.locator('.h-tools .icon-btn[aria-label="Mensajes fijados"]').click()

    console.log('Mensajes directos')
    await a.page.locator('.member', { hasText: 'Beto' }).click()
    await a.page.locator('.profile-card .btn', { hasText: 'Enviar mensaje' }).click()
    await a.page.waitForSelector('.ch.dm.selected')
    if (!/@Beto/.test(await a.page.getAttribute('.composer textarea', 'placeholder'))) throw new Error('placeholder de DM')
    // En un directo los archivos no se adjuntan al historial: el botón existe y abre el envío directo (se prueba en el bloque «envio»).
    if (!(await a.page.locator('.attach[aria-label="Adjuntar archivo"]').isVisible())) throw new Error('los directos ofrecen enviar archivos')
    const secret = 'el código del candado es 4711'
    await say(a, secret)
    await waitFor(async () => (await count(b, '.ch.dm')) === 1, 10000, 'Beto ve la conversación')
    await waitFor(async () => (await count(b, '.ch.dm.unread')) === 1, 5000, 'indicador de no leído en el directo')
    ok('el directo llega a Beto como conversación nueva con indicador de no leído')
    await b.page.locator('.ch.dm').click()
    await waitFor(async () => (await count(b, '.msg')) === 1, 5000, 'Beto lee el directo')
    if (!(await b.page.textContent('.msg .m-text')).includes('4711')) throw new Error('texto del directo')
    await say(b, 'recibido')
    await waitFor(async () => (await count(a, '.msg')) === 2, 10000, 'Ana recibe la respuesta')
    if ((await count(c, '.ch.dm')) !== 0) throw new Error('Carla no debería ver ninguna conversación')
    const leaked = await c.page.evaluate(() => document.body.innerText.includes('4711'))
    if (leaked) throw new Error('Carla ve el contenido del directo')
    const carlaStore = readLog(c.profile) // en disco está cifrado: se descifra con la clave de pruebas
    if (carlaStore.includes('candado')) throw new Error('el texto en claro se guardó en el disco de Carla')
    if (!carlaStore.includes('"t":"dm"')) throw new Error('Carla debería replicar el evento cifrado')
    ok('el tercero replica el evento pero no lo lee: ni en pantalla ni en su disco')
    await a.page.locator('.msg', { hasText: '4711' }).hover()
    await a.page.locator('.msg', { hasText: '4711' }).locator('.m-actions .icon-btn.danger').click()
    await a.page.locator('.modal .btn.danger').click()
    await waitFor(async () => (await count(b, '.msg')) === 1, 10000, 'Beto ve el borrado')
    ok('el autor borra su directo y desaparece en los dos lados')

    console.log('Silenciar')
    await b.page.locator('.ch:has(.ch-name:text-is("general"))').click() // Beto deja de mirar el directo
    const setLevel = async (p, row, label) => { await p.page.locator(row).first().click({ button: 'right' }); await p.page.locator('.ctxmenu .ctx-item', { hasText: label }).click() }
    await setLevel(b, '.ch.dm', 'Avisos: nada')
    await waitFor(async () => (await count(b, '.ch.dm.muted')) === 1, 3000, 'el directo se ve atenuado')
    await say(a, 'mensaje en silencio')
    await waitFor(async () => (await count(b, '.ch.dm .ch-name')) === 1, 3000, 'el directo sigue en la lista')
    await sleep(2500) // lo que tardaría en aparecer un no leído
    if ((await count(b, '.ch.dm.unread')) !== 0 || (await count(b, '.ch.dm .badge')) !== 0) throw new Error('un directo silenciado no debe marcar no leído ni número')
    ok('un directo silenciado («nada») no marca no leído ni suma número')
    await setLevel(b, '.ch.dm', 'Avisos: solo menciones')
    await say(a, 'ahora con menciones')
    await waitFor(async () => (await count(b, '.ch.dm.unread')) === 1, 8000, 'un directo cuenta como mención')
    ok('«solo menciones»: los mensajes directos siguen avisando')
    await b.page.locator('.ch.dm').click()
    await b.page.locator('.ch:has(.ch-name:text-is("general"))').click()
    await setLevel(b, '.ch.dm', 'Avisos: como la sala')
    await b.page.locator('.rail-item.active').click({ button: 'right' })
    await b.page.locator('.ctxmenu .ctx-item', { hasText: 'Avisos: nada' }).click()
    await waitFor(async () => (await count(b, '.rail-item.muted')) === 1, 3000, 'la sala se ve atenuada')
    await b.page.locator('.rail-item.active').click({ button: 'right' })
    await b.page.locator('.ctxmenu .ctx-item', { hasText: 'Avisos: todo' }).click()
    await waitFor(async () => (await count(b, '.rail-item.muted')) === 0, 3000, 'la sala vuelve a avisar')
    if (await b.page.evaluate(() => JSON.parse(localStorage.getItem('hc.mutes') || '{}')).then((m) => Object.keys(m).length)) throw new Error('quedaron silencios guardados')
    ok('silenciar y des-silenciar una sala; no queda nada guardado al volver a «todo»')

    console.log('Verificar identidad')
    const codeOf = async (p, who) => {
      await p.page.locator('.member', { hasText: who }).click()
      await p.page.locator('.profile-card .btn', { hasText: 'Verificar identidad' }).click()
      await p.page.waitForSelector('.safety-code')
      return (await p.page.textContent('.safety-code')).trim()
    }
    const codeA = await codeOf(a, 'Beto')
    if (!/^(\d{5} ){5}\d{5}$/.test(codeA)) throw new Error('formato del código de seguridad: ' + codeA)
    await a.page.locator('.modal .btn.link', { hasText: 'Cerrar' }).click()
    const codeB = await codeOf(b, 'Ana')
    if (codeA !== codeB) throw new Error(`los dos equipos deberían ver el mismo código: ${codeA} ≠ ${codeB}`)
    ok('Ana (mirando a Beto) y Beto (mirando a Ana) ven el mismo código de seguridad')
    await b.page.locator('.modal .btn.brand', { hasText: 'Coincide' }).click()
    await waitFor(async () => (await count(b, '.member .verified')) === 1, 3000, 'marca de verificado')
    if ((await count(a, '.member .verified')) !== 0) throw new Error('la verificación es solo de quien la hace')
    ok('«Coincide» deja una marca ✓ solo para quien verifica')

    console.log('Nombres que no se confunden')
    await b.page.locator('.up-btns .icon-btn').last().click()
    await b.page.locator('.st-item', { hasText: 'Mi cuenta' }).click()
    await b.page.fill('.st-content input.text', 'A n á')
    await b.page.locator('.st-content .btn.brand', { hasText: 'Guardar' }).click()
    await waitFor(async () => /se parece demasiado al de «Ana»/.test(await b.page.textContent('#toasts')), 5000, 'aviso de nombre parecido')
    if ((await b.page.textContent('.st-content .big')).trim() !== 'Beto') throw new Error('el nombre no debía cambiar')
    ok('un nombre que se confunde con otro («A n á» frente a «Ana») se rechaza al cambiarlo')
    await b.page.fill('.st-content input.text', 'Beto Gómez')
    await b.page.locator('.st-content .btn.brand', { hasText: 'Guardar' }).click()
    await waitFor(async () => /Nombre actualizado/.test(await b.page.textContent('#toasts')), 5000, 'nombre válido')
    await b.page.keyboard.press('Escape')
    await waitFor(async () => (await count(a, '.member:has-text("Beto Gómez")')) === 1, 10000, 'Ana ve el nombre nuevo')
    ok('un nombre distinto se acepta y llega a los demás')
    await a.page.locator('.ch:has(.ch-name:text-is("general"))').click()

    console.log('Archivos')
    await b.page.locator('.ch:has(.ch-name:text-is("general"))').click()
    const pdf = crypto.randomBytes(2 * 1024 * 1024)
    const f = tmpFile('informe final.pdf', pdf)
    await a.page.setInputFiles('input[type=file]', f)
    await waitFor(async () => (await count(a, '.pend')) === 1, 5000, 'archivo pendiente')
    if ((await count(a, '.pend img')) !== 0) throw new Error('un PDF no debe mostrarse como imagen')
    await a.page.keyboard.press('Enter')
    await waitFor(async () => (await count(b, '.file')) === 1, 10000, 'tarjeta de archivo en Beto')
    const sizeText = await b.page.textContent('.file .f-info small')
    if (!/PDF/.test(sizeText)) throw new Error('tipo de archivo: ' + sizeText)
    await new Promise((r) => setTimeout(r, 2000))
    if (fs.existsSync(path.join(b.profile, 'data', 'blobs', crypto.createHash('sha256').update(pdf).digest('hex')))) throw new Error('el PDF se descargó solo')
    ok('un PDF aparece como tarjeta y no se descarga hasta que se pide')
    await b.page.locator('.file .btn', { hasText: 'Descargar' }).click()
    await b.page.locator('.file .btn', { hasText: 'Guardar como' }).waitFor({ timeout: 20000 })
    const h = crypto.createHash('sha256').update(pdf).digest('hex')
    if (!readBlob(b.profile, h).equals(pdf)) throw new Error('contenido distinto')
    ok('"Descargar" lo trae (verificado por hash) y ofrece "Guardar como…"')

    console.log('Avatares')
    await a.page.locator('.up-id').click()
    await a.page.locator('.st-item', { hasText: 'Mi cuenta' }).click()
    const shot = await b.page.screenshot() // una imagen real cualquiera
    await a.page.setInputFiles('.st-content input[type=file]', { name: 'yo.png', mimeType: 'image/png', buffer: shot })
    await a.page.locator('.btn', { hasText: 'Quitar' }).waitFor({ timeout: 10000 })
    await a.page.keyboard.press('Escape')
    for (const p of [b, c]) await waitFor(() => p.page.evaluate(() => [...document.querySelectorAll('.member .avatar-img')].some((i) => i.complete && i.naturalWidth > 0)), 15000, p.name + ' ve el avatar de Ana')
    ok('el avatar nuevo de Ana se ve (imagen real) en la lista de los demás')
    const w = await b.page.evaluate(() => { const i = [...document.querySelectorAll('.member .avatar-img')].find((x) => x.naturalWidth); return i.naturalWidth })
    if (w !== 256) throw new Error('el avatar debería ser de 256 px, es ' + w)
    ok('se recorta al centro y se reduce a 256 px')

    console.log('Vistas previas de enlaces')
    await say(c, `mirad esto http://127.0.0.1:${web.address().port}/receta`)
    for (const p of all) await waitFor(async () => (await count(p, '.embed')) === 1, 15000, p.name + ' ve la vista previa')
    const e = await a.page.textContent('.embed')
    if (!/Receta de tortilla/.test(e) || !/La mejor tortilla/.test(e) || !/Cocina Fácil/.test(e)) throw new Error('contenido de la vista previa: ' + e)
    await sleep(1500)
    if (visits !== 1) throw new Error('la página se visitó ' + visits + ' veces; debería hacerlo solo quien envía')
    ok('Carla envía un enlace y los tres ven título, descripción y sitio; la página se visitó una sola vez (la de quien lo envía)')
    // sin la variable de pruebas, un servidor local NO se visita
    const d = await spawn('Dani', { HUMBLECHAT_TEST_PREVIEW: '' })
    await waitFor(async () => (await count(d, '.member:not(.offline)')) === 4, 25000, 'Dani entra')
    let hits = 0
    web.removeAllListeners('request')
    web.on('request', (_q, r) => { hits++; r.end('<title>x</title>') })
    await say(d, `http://127.0.0.1:${web.address().port}/secreto`)
    await sleep(3500)
    if (hits) throw new Error('la app visitó un servidor local')
    if ((await count(a, '.embed')) !== 1) throw new Error('no debería haber vista previa de una dirección privada')
    ok('un enlace a la red local no se visita ni se previsualiza (protección SSRF en la app real)')
  } catch (e) {
    await capturarFallo('e2e2')
    throw e
  } finally {
    for (const p of apps) await p.app.close().catch(() => {})
    web.close()
    await net.testnet.destroy()
  }
}


const hears = (p, who) => p.page.locator(`.vuser:has-text("${who}").speaking`).count().then((n) => n > 0)
const joinVoice = (ps) => everyone(ps, (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click())
const evalApp = (p, fn, arg) => p.page.evaluate(fn, arg)

async function sistema() {
  const net = await startNet()
  const apps = []
  const mk = async (name, o = {}) => { const p = await launch(net, name, o); apps.push(p); return p }
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  try {
    console.log('Sala y código (el bloqueo por versión se prueba en test/gate.js)')
    const a = await mk('Ana')
    const b = await mk('Beto', { noKey: true, ready: '.setup' })
    await b.page.fill('#code', 'esto no vale'); await b.page.click('#join')
    await waitFor(async () => /no es válido/.test(await b.page.textContent('#error')), 5000, 'error de código')
    ok('sin llave arranca en la pantalla de bienvenida y rechaza un código inválido con un mensaje claro')
    await b.page.fill('#code', formatCode(net.key).toUpperCase()); await b.page.click('#join')
    await b.page.waitForSelector('.sb-header', { timeout: 20000 })
    await waitFor(async () => (await count(a, '.member:not(.offline)')) === 2, 25000, 'se ven tras unirse')
    ok('Beto entra pegando el código (en mayúsculas y con guiones) y se encuentra con Ana')
    await b.page.locator('.up-btns .icon-btn').last().click()
    await b.page.locator('.st-item', { hasText: 'Sala' }).click()
    await b.page.waitForSelector('.fp')
    if ((await b.page.textContent('.fp')).replace(/\s/g, '') !== fingerprint(net.key).replace(/\s/g, '')) throw new Error('huella distinta')
    ok('la huella de la sala coincide en los dos equipos')
    await close()

    console.log('Audio: supresión de ruido, umbral y pulsar para hablar')
    const env = { HUMBLECHAT_FAKE_AUDIO_FILE: path.join(__dirname, 'speech.wav') }
    const n2 = await startNet()
    const x = await launch(n2, 'Ana', { env }); const y = await launch(n2, 'Beto', { env }); apps.push(x, y)
    await waitFor(async () => (await count(y, '.member:not(.offline)')) === 2, 25000, 'se ven')
    await joinVoice([x, y])
    await waitFor(() => hears(y, 'Ana'), 40000, 'Beto oye a Ana')
    ok('con la supresión estándar, Beto oye a Ana')
    const mod = (p, what, arg) => p.page.evaluate(async ({ what, arg }) => {
      const { state } = await import('/state.js'); const { voice } = await import('/voice.js')
      if (what === 'denoise') { state.prefs.denoise = arg; await voice.applyDevices() }
      if (what === 'gate') state.prefs.gate = arg
      if (what === 'ptt') state.prefs.ptt = { on: true, key: { code: arg.code, hook: arg.hook, label: 'F9' } }
      if (what === 'ptt-global') { state.prefs.ptt = { on: true, key: { code: null, hook: arg, label: 'F9' } }; await window.humble.pttConfigure({ on: true, hook: arg }) }
    }, { what, arg })
    await mod(x, 'denoise', 'advanced')
    await sleep(3000)
    if ((await x.page.locator('.toast.warn').allTextContents()).some((t) => /avanzada/.test(t))) throw new Error('la supresión avanzada avisó de un fallo')
    await waitFor(() => hears(y, 'Ana'), 20000, 'Beto oye a Ana con RNNoise')
    ok('con la supresión avanzada (RNNoise en WebAssembly sobre el micrófono real) Beto sigue oyendo a Ana')
    await mod(x, 'denoise', 'standard')
    await mod(x, 'gate', { on: true, level: 0.9 })
    await sleep(2500)
    if (await hears(y, 'Ana')) throw new Error('con el umbral alto debería haber silencio')
    await mod(x, 'gate', { on: true, level: 0.003 })
    await waitFor(() => hears(y, 'Ana'), 15000, 'Beto oye a Ana con umbral bajo')
    ok('umbral de sensibilidad: alto = silencio, bajo = se oye')
    await mod(x, 'gate', { on: false, level: 0.05 })
    await mod(x, 'ptt', { code: 'F9', hook: 67 })
    await sleep(2500)
    if (await hears(y, 'Ana')) throw new Error('sin pulsar la tecla debería haber silencio')
    await x.page.keyboard.down('F9')
    await waitFor(() => hears(y, 'Ana'), 15000, 'PTT en ventana')
    await x.page.keyboard.up('F9')
    await sleep(2500)
    if (await hears(y, 'Ana')) throw new Error('al soltar la tecla debería volver el silencio')
    ok('pulsar para hablar (tecla con la ventana enfocada): silencio, se oye mientras se pulsa, silencio al soltar')
    let xdotool = false
    try { execSync('xdotool version', { stdio: 'ignore' }); xdotool = process.platform === 'linux' } catch {}
    if (xdotool) {
      const { UiohookKey } = require('uiohook-napi')
      await mod(x, 'ptt-global', UiohookKey.F9)
      await sleep(1500)
      if (await hears(y, 'Ana')) throw new Error('PTT global: debería haber silencio')
      execSync('xdotool keydown F9')
      await waitFor(() => hears(y, 'Ana'), 12000, 'PTT global')
      execSync('xdotool keyup F9')
      ok('pulsar para hablar con tecla GLOBAL (gancho del sistema): se oye al pulsar')
    } else console.log('  - PTT global omitido (sin xdotool o fuera de Linux)')
    await close()
    await n2.testnet.destroy()

    console.log('Voz sin conexión directa (relé por un tercero)')
    const n3 = await startNet()
    const [p1, p2, p3] = [await launch(n3, 'Ana', { env }), await launch(n3, 'Beto', { env }), await launch(n3, 'Carlos', { env })]
    apps.push(p1, p2, p3)
    for (const p of [p1, p2, p3]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 25000, 'se ven')
    const idOf = (p) => p.page.evaluate(() => window.humble.init().then((i) => i.me.id))
    const [i1, i2] = [await idOf(p1), await idOf(p2)]
    await p1.page.evaluate((v) => localStorage.setItem('hc.dbg', JSON.stringify({ blockDirect: [v] })), i2)
    await p2.page.evaluate((v) => localStorage.setItem('hc.dbg', JSON.stringify({ blockDirect: [v] })), i1)
    await joinVoice([p1, p2, p3])
    await waitFor(() => hears(p2, 'Ana'), 90000, 'Beto oye a Ana por relé')
    await waitFor(() => hears(p1, 'Beto'), 40000, 'Ana oye a Beto por relé')
    ok('Ana y Beto, sin conexión directa entre ellos, se oyen a través de Carlos')
    await close()
    await n3.testnet.destroy()

    console.log('Integración con el sistema: bandeja y audio al compartir pantalla')
    const n4 = await startNet()
    const t = await launch(n4, 'Ana', { env: { HUMBLECHAT_FORCE_TRAY: '1' } }); apps.push(t)
    const hidden = await t.app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.close(); return { visible: w.isVisible(), destroyed: w.isDestroyed() } })
    if (hidden.visible || hidden.destroyed) throw new Error('con bandeja, cerrar debe ocultar la ventana sin destruirla')
    await t.app.evaluate(({ app }) => app.emit('second-instance'))
    if (!(await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()))) throw new Error('la ventana no volvió a mostrarse')
    ok('cerrar la ventana con bandeja la oculta (la app sigue viva) y abrir de nuevo la muestra')
    await close()
    const w = await launch(n4, 'Ana', { env: { HUMBLECHAT_FAKE_PLATFORM: 'win32' } }); const l = await launch(n4, 'Beto'); apps.push(w, l)
    await waitFor(async () => (await count(l, '.member:not(.offline)')) === 2, 25000, 'se ven')
    await joinVoice([w, l])
    await waitFor(async () => (await count(w, '.vuser')) === 2, 10000, 'sala')
    for (let i = 0; i < 4; i++) {
      await w.page.locator('.round[aria-label="Compartir pantalla"]').click()
      if (await w.page.locator('.src-card').first().waitFor({ timeout: 25000 }).then(() => true, () => false)) break
      await w.page.keyboard.press('Escape')
    }
    if ((await count(w, '.chk')) !== 1) throw new Error('en Windows debería ofrecerse el audio del sistema')
    await w.page.keyboard.press('Escape')
    await l.page.locator('.round[aria-label="Compartir pantalla"]').click()
    for (let i = 0; i < 4 && !(await count(l, '.src-card')); i++) await sleep(1500)
    if ((await count(l, '.chk')) !== 0) throw new Error('fuera de Windows no debe ofrecerse el audio del sistema')
    ok('la casilla "audio del sistema" aparece en Windows y no en Linux')
  } catch (e) {
    await capturarFallo('e2e2')
    throw e
  } finally {
    for (const p of apps) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Utilidades de la llamada: el resultado lo calcula quien pulsa y lo ven igual todos los de la llamada. */
/**
 * Superposición de «quién habla» con Electron REAL: una ventanita transparente, siempre encima, que no recibe clics ni foco, en la esquina
 * elegida; con los nombres de la llamada; que se mueve al cambiar el ajuste y desaparece al apagarlo o al salir de la llamada.
 * (HUMBLECHAT_OVERLAY_TEST: se ve aunque Pchat esté delante; fuera de las pruebas solo se ve cuando está detrás.)
 */
async function superposicion() {
  const net = await startNet()
  const apps = []
  const ventana = (p) => p.app.windows().find((w) => /overlay\.html/.test(w.url()))
  const geom = (p) => p.app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows().find((x) => /overlay\.html/.test(x.webContents.getURL()))
    if (!w) return null
    return { b: w.getBounds(), wa: screen.getPrimaryDisplay().workArea, top: w.isAlwaysOnTop(), focusable: w.isFocusable(), visible: w.isVisible() }
  })
  const filas = async (p) => (await ventana(p).locator('.row').allTextContents()).map((t) => t.trim())
  const ajustes = async (p, fn) => { await p.page.locator('.up-btns .icon-btn').last().click(); await p.page.locator('.st-item', { hasText: 'Voz y vídeo' }).click(); await fn(); await p.page.keyboard.press('Escape'); await p.page.waitForSelector('.layer.settings', { state: 'detached', timeout: 10000 }) }
  try {
    console.log('Superposición de «quién habla»')
    const ana = await launch(net, 'Ana', { env: { HUMBLECHAT_OVERLAY_TEST: '1' } }); apps.push(ana)
    const beto = await launch(net, 'Beto'); apps.push(beto)
    for (const p of [ana, beto]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 2, 30000, 'se ven')
    await everyone([ana, beto], (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click())
    for (const p of [ana, beto]) await waitFor(async () => (await count(p, '.vuser')) === 2, 20000, 'los dos en la llamada')
    if (await geom(ana)) throw new Error('apagada (por defecto), no debe existir la ventana de la superposición')
    ok('por defecto la superposición está apagada: no hay ninguna ventana')

    // Un clic en el botón de la llamada la enciende; con «Todos» salen los dos de la llamada
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlayMode"][data-v="all"]').waitFor({ state: 'detached', timeout: 1000 }).catch(() => {}) })
    await ana.page.locator('[data-overlay="1"]').click()
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlayMode"][data-v="all"]').click() })
    await waitFor(async () => !!(await geom(ana)) && (await filas(ana)).length === 2, 20000, 'aparece la superposición con los dos')
    let g = await geom(ana)
    if (!g.top || g.focusable) throw new Error('debe ir siempre encima y NO aceptar el foco: ' + JSON.stringify(g))
    const nombres = (await filas(ana)).join('|')
    if (!/Ana/.test(nombres) || !/Beto/.test(nombres)) throw new Error('debería listar a los dos: ' + nombres)
    ok(`el botón de la llamada enciende la superposición: ventana siempre encima, sin foco, con ${nombres.replace('|', ' y ')}`)

    // Esquina y tamaño
    const dentro = (g2, esq) => {
      const { b, wa } = g2
      const izq = b.x - wa.x; const der = wa.x + wa.width - (b.x + b.width); const arr = b.y - wa.y; const aba = wa.y + wa.height - (b.y + b.height)
      return esq === 'tr' ? der === 16 && arr === 16 : esq === 'tl' ? izq === 16 && arr === 16 : esq === 'bl' ? izq === 16 && aba === 16 : der === 16 && aba === 16
    }
    if (!dentro(g, 'tr')) throw new Error('por defecto, arriba a la derecha a 16 px del borde: ' + JSON.stringify(g))
    for (const [esq, nombre] of [['bl', 'Abajo izquierda'], ['tl', 'Arriba izquierda'], ['br', 'Abajo derecha']]) {
      await ajustes(ana, async () => { await ana.page.locator(`[data-ov="overlayCorner"][data-v="${esq}"]`).click() })
      await waitFor(async () => { const x = await geom(ana); return x && dentro(x, esq) }, 8000, nombre)
    }
    const h0 = (await geom(ana)).b
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlaySize"][data-v="l"]').click() })
    await waitFor(async () => (await geom(ana)).b.width > h0.width, 8000, 'tamaño grande')
    ok('las cuatro esquinas quedan a 16 px del borde y el tamaño grande agranda la ventana')
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlaySize"][data-v="m"]').click(); await ana.page.locator('[data-ov="overlayCorner"][data-v="tr"]').click() })

    // «Solo quien habla» frente a «Todos»: si Beto silencia su micro, sale de la lista en el primero y se queda atenuado en el segundo
    await beto.page.locator('.round[aria-label^="Silenciar"]').first().click()
    await waitFor(async () => /Beto/.test((await filas(ana)).join('|')) && (await ventana(ana).locator('.row:not(.s)').count()) >= 1, 15000, 'en «Todos», Beto sigue en la lista pero sin resaltar')
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlayMode"][data-v="speaking"]').click() })
    await waitFor(async () => !/Beto/.test((await filas(ana)).join('|')), 15000, 'en «Solo quien habla», Beto (callado) desaparece')
    if ((await filas(ana)).length > 1) throw new Error('en «Solo quien habla», con Beto callado, solo puede quedar Ana (y a veces nadie, entre pitidos del micro de pruebas): ' + (await filas(ana)).join('|'))
    await beto.page.locator('.round.off').first().click() // Beto vuelve a hablar
    await waitFor(async () => /Beto/.test((await filas(ana)).join('|')), 15000, 'Beto vuelve a salir al hablar')
    ok('«Solo quien habla» quita a quien calla (Beto, con el micro silenciado) y lo vuelve a poner al hablar; «Todos» lo deja atenuado')
    await ajustes(ana, async () => { await ana.page.locator('[data-ov="overlayMode"][data-v="all"]').click() })

    // Apagar: la ventana desaparece del todo
    await ana.page.locator('[data-overlay="1"]').click()
    await waitFor(async () => !(await geom(ana)), 8000, 'se cierra al apagarla')
    ok('al apagarla desaparece la ventana (no queda nada abierto)')

    // Encender de nuevo y colgar: sin llamada no hay superposición
    await ana.page.locator('[data-overlay="1"]').click()
    await waitFor(async () => !!(await geom(ana)) && (await filas(ana)).length >= 1, 15000, 'vuelve')
    await ana.page.locator('.round.hang').click()
    await waitFor(async () => { const x = await geom(ana); return !x || !x.visible }, 10000, 'sin llamada se esconde')
    ok('al colgar la llamada la superposición se esconde')

    // Donde el sistema no lo permite (Wayland; aquí se simula sin arrancar Wayland): ni botón en la llamada, y Ajustes lo explica
    const wl = await launch(net, 'Carla', { env: { HUMBLECHAT_FAKE_NO_OVERLAY: '1', HUMBLECHAT_OVERLAY_TEST: '1' } }); apps.push(wl)
    await wl.page.locator('.vch .ch', { hasText: 'General' }).click()
    await waitFor(async () => (await count(wl, '.round.hang')) === 1, 15000, 'Carla en la llamada')
    if (await count(wl, '[data-overlay="1"]')) throw new Error('en Wayland no debe haber botón de superposición')
    await ajustes(wl, async () => { await wl.page.locator('.ov-box', { hasText: 'No está disponible en este sistema' }).waitFor({ timeout: 5000 }) })
    if (await geom(wl)) throw new Error('en Wayland no se crea ninguna ventana de superposición')
    ok('en Wayland (donde el sistema no deja dibujar encima) no hay botón, Ajustes lo explica y no se crea ninguna ventana')
  } catch (e) {
    await capturarFallo('e2e2-superposicion')
    throw e
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

async function utilidades() {
  const net = await startNet()
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  const abrir = async (p, item) => { await p.page.locator('.vcontrols [data-tools="1"]').click(); await p.page.locator('.ctx-item', { hasText: item }).click() }
  const resultado = async (p, kind) => {
    await p.page.locator(`.util-result[data-kind="${kind}"][data-done="1"]`).waitFor({ timeout: 15000 })
    return p.page.locator('.util-result').getAttribute('data-result')
  }
  const cerrar = (p) => p.page.locator('.util-result .btn.brand').click()
  try {
    console.log('Utilidades de la llamada')
    const a = await launch(net, 'Ana'); apps.push(a)
    const b = await launch(net, 'Beto'); apps.push(b)
    for (const p of [a, b]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 2, 25000, 'se ven')
    for (const p of [a, b]) await p.page.locator('.vch .ch', { hasText: 'General' }).click()
    for (const p of [a, b]) await waitFor(async () => (await count(p, '.vuser')) === 2 && (await count(p, '.callpanel')) === 1, 20000, 'los dos en la llamada')

    // Ruleta con una opción añadida a mano
    await abrir(a, 'Ruleta')
    const chips = await a.page.locator('.util-panel .chip').allTextContents()
    if (chips.length !== 2 || !chips.includes('Ana') || !chips.includes('Beto')) throw new Error('la ruleta debería traer un hueco por cada persona de la llamada: ' + chips)
    await a.page.fill('.util-panel input.text', 'Pizza'); await a.page.keyboard.press('Enter')
    if ((await a.page.locator('.util-panel .chip').count()) !== 3) throw new Error('no se añadió la opción a mano')
    await a.page.locator('[data-go="wheel"]').click()
    const [ra, rb] = [await resultado(a, 'wheel'), await resultado(b, 'wheel')]
    if (ra !== rb) throw new Error(`la ruleta no cae igual para todos: ${ra} / ${rb}`)
    if (!['Ana', 'Beto', 'Pizza'].includes(ra)) throw new Error('ganador desconocido: ' + ra)
    for (const p of [a, b]) if ((await count(p, '.stage.util-stage .util-result')) !== 1 || (await count(p, '.modal-bg')) !== 0) throw new Error('la ruleta debe verse EN la sala (escenario de la llamada), no en una ventana flotante')
    ok(`ruleta: un hueco por persona de la llamada y una opción propia; a los dos les cae en «${ra}»`)
    await cerrar(a); await cerrar(b)

    // Con una sola opción no gira
    await abrir(a, 'Ruleta')
    await a.page.locator('.util-panel .chip', { hasText: 'Beto' }).click()
    await a.page.locator('[data-go="wheel"]').click()
    await a.page.locator('.toast', { hasText: 'al menos 2' }).waitFor({ timeout: 5000 })
    await a.page.locator('[data-util=close]').click()
    ok('con menos de 2 opciones avisa en vez de girar')

    // Equipos
    await abrir(a, 'Equipos')
    await a.page.locator('[data-go="teams"]').click()
    const [ta, tb] = [await resultado(a, 'teams'), await resultado(b, 'teams')]
    if (ta !== tb) throw new Error('los equipos no coinciden: ' + ta + ' / ' + tb)
    if (ta.split('|').length !== 2 || !['Ana|Beto', 'Beto|Ana'].includes(ta)) throw new Error('equipos inesperados: ' + ta)
    ok('equipos aleatorios: dos equipos con una persona cada uno, iguales para los dos')
    await cerrar(a); await cerrar(b)

    // Cara o cruz
    await abrir(b, 'Cara o cruz') // lo lanza Beto: también funciona al revés
    const [ca, cb] = [await resultado(b, 'coin'), await resultado(a, 'coin')]
    if (ca !== cb || !['cara', 'cruz'].includes(ca)) throw new Error('moneda: ' + ca + ' / ' + cb)
    ok(`cara o cruz lanzado por Beto: los dos ven «${ca}»`)
    await cerrar(a); await cerrar(b)

    // Dado y orden
    await abrir(a, 'Dado')
    await a.page.selectOption('.util-panel select >> nth=0', '20'); await a.page.selectOption('.util-panel select >> nth=1', '3')
    await a.page.locator('[data-go="dice"]').click()
    const [da, db] = [await resultado(a, 'dice'), await resultado(b, 'dice')]
    if (da !== db || da.split(',').length !== 3 || da.split(',').some((x) => +x < 1 || +x > 20)) throw new Error('dado: ' + da + ' / ' + db)
    ok(`dado: 3 dados de 20 caras, iguales para los dos (${da})`)
    await cerrar(a); await cerrar(b)
    await abrir(a, 'Orden')
    await a.page.locator('[data-go="order"]').click()
    const [oa, ob] = [await resultado(a, 'order'), await resultado(b, 'order')]
    if (oa !== ob || !['Ana>Beto', 'Beto>Ana'].includes(oa)) throw new Error('orden: ' + oa + ' / ' + ob)
    ok('orden aleatorio: igual para los dos')
    await cerrar(a); await cerrar(b)

    // Temporizador: la misma cuenta atrás para los dos (con el tiempo acelerado para probarlo), y parar es para todos
    for (const p of [a, b]) await p.page.evaluate(() => localStorage.setItem('hc.dbg', JSON.stringify({ timerScale: 0.03 })))
    await abrir(a, 'Temporizador')
    await a.page.locator('[data-mins="1"]').click()
    await a.page.fill('.util-panel input[placeholder^="Para qué"]', 'Descanso')
    await a.page.locator('[data-go="timer"]').click()
    for (const p of [a, b]) {
      await p.page.locator('.util-result[data-kind="timer"] .timer-clock').waitFor({ timeout: 10000 })
      if (!/Descanso/.test(await p.page.locator('.util-result .timer-label').textContent())) throw new Error('el temporizador debería llevar el nombre')
      if ((await count(p, '.stage.util-stage .util-result')) !== 1 || (await count(p, '.modal-bg')) !== 0) throw new Error('el temporizador debe verse EN la sala, no en una ventana flotante')
    }
    for (const p of [a, b]) await resultado(p, 'timer')
    for (const p of [a, b]) if (!/Tiempo/.test(await p.page.locator('.timer-clock').textContent())) throw new Error('al acabar debe poner «¡Tiempo!»')
    ok('temporizador: los dos ven la misma cuenta atrás con su nombre y acaba a la vez («¡Tiempo!»)')
    await cerrar(a); await cerrar(b)
    await abrir(b, 'Temporizador') // lo lanza Beto y lo para Ana: parar es para todos
    await b.page.locator('[data-mins="30"]').click()
    await b.page.locator('[data-go="timer"]').click()
    await a.page.locator('.util-result[data-kind="timer"] .timer-clock').waitFor({ timeout: 10000 })
    await a.page.locator('[data-go="timerStop"]').click()
    for (const p of [a, b]) await waitFor(async () => (await count(p, '.util-result')) === 0, 8000, 'el temporizador se para en los dos')
    ok('temporizador: cualquiera lo puede parar y se para para todos')
    await a.page.evaluate(() => localStorage.removeItem('hc.dbg')); await b.page.evaluate(() => localStorage.removeItem('hc.dbg'))

    // Pizarra compartida: dibujan los dos, deshacer es solo lo propio, quien llega tarde la ve, y borrar todo es para todos
    const tablero = (p) => p.page.locator('[data-kind=board]') // la pizarra está EN la sala (el escenario de la llamada), no en una ventana
    const trazos = async (p) => (await p.page.locator('.board-info').textContent()).trim()
    const dibujar = async (p, de, a2) => {
      const bb = await p.page.locator('.board-canvas').boundingBox()
      await p.page.mouse.move(bb.x + bb.width * de[0], bb.y + bb.height * de[1])
      await p.page.mouse.down()
      for (let i = 1; i <= 8; i++) await p.page.mouse.move(bb.x + bb.width * (de[0] + ((a2[0] - de[0]) * i) / 8), bb.y + bb.height * (de[1] + ((a2[1] - de[1]) * i) / 8))
      await p.page.mouse.up()
    }
    const pintado = (p, fx, fy) => p.page.evaluate(([x, y]) => { const c = document.querySelector('.board-canvas'); const d = c.getContext('2d').getImageData(Math.round(c.width * x), Math.round(c.height * y), 1, 1).data; return d[0] + d[1] + d[2] }, [fx, fy])
    await abrir(a, 'Pizarra')
    await tablero(a).waitFor({ timeout: 5000 })
    if (!/vac[ií]a/.test(await trazos(a))) throw new Error('la pizarra debería empezar vacía')
    await dibujar(a, [0.2, 0.3], [0.5, 0.3])
    await tablero(b).waitFor({ timeout: 10000 }) // a quien está en la llamada se le abre sola al dibujar otro
    await waitFor(async () => /^1 trazo/.test(await trazos(b)), 10000, 'Beto ve el trazo de Ana')
    const fondo = await pintado(b, 0.9, 0.9)
    if ((await pintado(b, 0.35, 0.3)) === fondo) throw new Error('el trazo de Ana debería verse pintado en la pizarra de Beto')
    ok('pizarra: lo que dibuja Ana se abre sola y aparece pintado en la pizarra de Beto')
    await dibujar(b, [0.2, 0.6], [0.5, 0.6])
    await waitFor(async () => /^2 trazos/.test(await trazos(a)) && /^2 trazos/.test(await trazos(b)), 10000, 'los dos ven los dos trazos')
    ok('pizarra: dibujan los dos a la vez y los dos ven los dos trazos')
    await a.page.locator('[data-board="undo"]').click()
    await waitFor(async () => /^1 trazo/.test(await trazos(a)) && /^1 trazo/.test(await trazos(b)), 10000, 'deshacer quita el de Ana en los dos')
    if ((await pintado(b, 0.35, 0.3)) !== fondo) throw new Error('al deshacer, el trazo de Ana debe desaparecer también de la pizarra de Beto')
    await a.page.locator('[data-board="undo"]').click() // Ana ya no tiene trazos: el de Beto no se toca
    await sleep(500)
    if (!/^1 trazo/.test(await trazos(b))) throw new Error('deshacer solo quita lo propio: el trazo de Beto debe seguir')
    ok('pizarra: deshacer quita solo tu último trazo (el de Beto sigue ahí)')
    // Si alguien cierra la pizarra, no se le vuelve a abrir sola; pero se queda guardada
    await b.page.locator('[data-board=close]').click()
    await dibujar(a, [0.2, 0.8], [0.6, 0.8])
    await waitFor(async () => /^2 trazos/.test(await trazos(a)), 5000, 'Ana tiene dos')
    await sleep(1200)
    if (await tablero(b).count()) throw new Error('la pizarra no debe volver a abrirse sola a quien la cerró')
    await abrir(b, 'Pizarra')
    await waitFor(async () => /^2 trazos/.test(await trazos(b)), 5000, 'al reabrirla se ve todo')
    ok('pizarra: quien la cierra no se ve molestado, y al reabrirla está todo lo dibujado')
    // Quien llega a la llamada con la pizarra ya empezada la recibe
    const c = await launch(net, 'Carla'); apps.push(c)
    await waitFor(async () => (await count(c, '.member:not(.offline)')) === 3, 25000, 'Carla ve a los demás')
    await c.page.locator('.vch .ch', { hasText: 'General' }).click()
    await tablero(c).waitFor({ timeout: 20000 })
    await waitFor(async () => /^2 trazos/.test(await trazos(c)), 15000, 'Carla recibe lo ya dibujado')
    ok('pizarra: quien entra tarde a la llamada recibe lo que ya estaba dibujado')
    // Borrar todo pide confirmación y es para todos
    await a.page.locator('[data-board="clear"]').click()
    if (!/^2 trazos/.test(await trazos(a))) throw new Error('con un solo clic no debe borrar')
    await a.page.locator('[data-board="clear"]').click()
    for (const p of [a, b, c]) await waitFor(async () => /vac[ií]a/.test(await trazos(p)), 10000, 'se borra en todos')
    ok('pizarra: «Borrar todo» pide confirmación (dos clics) y vacía la pizarra de todos')
  } catch (e) {
    await capturarFallo('e2e2-utilidades')
    throw e
  } finally {
    await close()
    await net.testnet.destroy().catch(() => {})
  }
}

/**
 * «Escuchar juntos» con tres aplicaciones reales y un YouTube simulado (HUMBLECHAT_FAKE_MUSIC): la primera letra del id decide cómo
 * se porta el vídeo (S dura 6 s, L 240 s, M 20 s, E falla y N no se puede incrustar). Se ejecuta con los dos motores:
 *   · 'embed': el reproductor incrustado con un `YT` de mentira con reloj propio;
 *   · 'watch': el motor de producción (página de vídeo) contra una página falsa con la misma API de `#movie_player`.
 * Lo que NO se puede probar aquí es YouTube de verdad: eso lo hace la sonda `test/youtube.js` (en un PC con IP normal).
 */
async function musica(engine = 'embed') {
  const net = await startNet()
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  const watch = engine === 'watch'
  const env = { HUMBLECHAT_FAKE_MUSIC: watch ? 'watch' : '1' }
  const [CORTA, LARGA, MEDIA, ERROR, NOINCRUSTA] = ['Scorta00001', 'Larga000001', 'Media000001', 'Error000001', 'Nope0000001']
  // Lo que cuenta el reproductor de cada instancia (su ventana oculta), o null si no tiene
  const reproductor = (p) => p.app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith('http://127.0.0.1'))
    if (!w) return null
    const r = await w.webContents.executeJavaScript('window.__player ? window.__player.snapshot() : null')
    if (r && r.mute === undefined) r.mute = w.webContents.isAudioMuted() // el motor «watch» silencia la ventana entera
    return r
  })
  const en = async (p, st) => { const r = await reproductor(p); return r && r.st === st ? r : null }
  const panel = (p) => p.page.locator('.music-dock')
  const abrir = async (p) => { if (!(await panel(p).count())) await p.page.locator('.vcontrols [data-music="1"]').click(); await panel(p).waitFor({ timeout: 5000 }) }
  const pegar = async (p, id) => { await abrir(p); await p.page.fill('.music-dock .mu-add input', 'https://youtu.be/' + id); await p.page.keyboard.press('Enter') }
  const cola = (p) => count(p, '.music-dock .mu-queue .mu-q')
  const entrar = (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click()
  const pulsar = (p, mu) => p.page.locator(`.music-dock [data-mu="${mu}"]`).click()
  const todos = (ps, f, ms, what) => waitFor(async () => { for (const p of ps) if (!(await f(p))) return false; return true }, ms, what)
  try {
    console.log(`Escuchar juntos (música sincronizada en la llamada) · motor ${engine}`)
    const a = await launch(net, 'Ana', { env }); apps.push(a)
    const b = await launch(net, 'Beto', { env }); apps.push(b)
    const c = await launch(net, 'Carla', { env }); apps.push(c)
    for (const p of [a, b, c]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 30000, 'se ven')
    for (const p of [a, b]) await entrar(p)
    for (const p of [a, b]) await waitFor(async () => (await count(p, '.vuser')) === 2 && (await count(p, '.callpanel')) === 1, 20000, 'Ana y Beto en la llamada')

    // Ana pone una canción: suena para ella; Beto se entera pero no la oye hasta que decida
    await pegar(a, LARGA)
    await waitFor(() => en(a, 'playing'), 15000, 'suena en el equipo de Ana')
    if ((await a.page.locator('.music-dock .mu-title').textContent()) !== 'Canción Larga') throw new Error('el título no es el de la consulta (oEmbed)')
    await b.page.locator('.toast', { hasText: 'ha puesto música' }).waitFor({ timeout: 15000 })
    await waitFor(async () => (await b.page.locator('.vcontrols [data-music="1"].ping').count()) === 1, 5000, 'el botón de Beto llama la atención')
    if (await reproductor(b)) throw new Error('Beto no ha elegido escuchar y ya tiene un reproductor')
    await abrir(b)
    await waitFor(async () => (await cola(b)) === 1, 10000, 'Beto ve la cola de Ana')
    if ((await b.page.locator('.music-dock [data-mu="listen"]').textContent()) !== 'Escuchar juntos') throw new Error('el botón de Beto debería ofrecer escuchar')
    ok('Ana pone música: a ella le suena y Beto ve la cola, recibe el aviso y NO la oye hasta decidirlo')
    await pulsar(b, 'listen')
    await waitFor(() => en(b, 'playing'), 15000, 'suena en el equipo de Beto')
    const [pa, pb] = [await reproductor(a), await reproductor(b)]
    if (pa.n !== pb.n || Math.abs(pa.pos - pb.pos) > 4) throw new Error(`no están sincronizados: ${pa.pos} / ${pb.pos}`)
    ok(`Beto elige escuchar y entra en el mismo punto (${pa.pos.toFixed(1)} s / ${pb.pos.toFixed(1)} s)`)

    // Pausa y reanuda: lo ve todo el mundo
    await pulsar(a, 'play')
    await todos([a, b], (p) => en(p, 'paused'), 10000, 'los dos en pausa')
    await pulsar(b, 'play') // y lo reanuda otra persona, no la que pausó
    await todos([a, b], (p) => en(p, 'playing'), 10000, 'los dos suenan otra vez')
    ok('pausar (Ana) y reanudar (Beto) se aplica a los dos')

    // Buscar un punto: clic en la barra (Ana)
    await waitFor(async () => (await a.page.locator('.mu-times span').last().textContent()) === '4:00', 8000, 'se conoce la duración')
    const box = await a.page.locator('.mu-bar').boundingBox()
    await a.page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2)
    await waitFor(async () => { const [x, y] = [await reproductor(a), await reproductor(b)]; return Math.abs(x.pos - 120) < 8 && Math.abs(y.pos - x.pos) < 4 }, 15000, 'los dos saltan a la mitad')
    ok('buscar un punto en la barra: los dos saltan a la mitad de la canción')

    // Un reproductor que se desvía se corrige solo
    await b.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith('http://127.0.0.1')).webContents.executeJavaScript('window.__player.nudge(-60)'))
    await waitFor(async () => { const [x, y] = [await reproductor(a), await reproductor(b)]; return Math.abs(y.pos - x.pos) < 4 }, 20000, 'Beto se vuelve a sincronizar')
    ok('si el reproductor de Beto se atrasa 60 s, vuelve solo a la posición de los demás')

    // Beto añade otra canción: se pone en cola, no interrumpe lo que suena
    await pegar(b, CORTA)
    await waitFor(async () => (await cola(a)) === 2 && (await cola(b)) === 2, 10000, 'las dos colas tienen 2')
    if ((await a.page.locator('.music-dock .mu-queue .mu-q.now .mu-qn').textContent()) !== 'Canción Larga') throw new Error('añadir no debe cambiar lo que suena')
    ok('Beto añade una canción: llega a la cola de Ana y no interrumpe la que suena')

    // Carla llega tarde a la llamada: recibe la cola y la posición de ahora
    await entrar(c)
    await waitFor(async () => (await count(c, '.vuser')) === 3, 20000, 'Carla en la llamada')
    await abrir(c)
    await waitFor(async () => (await cola(c)) === 2, 20000, 'Carla recibe la cola')
    await pulsar(c, 'listen')
    await waitFor(() => en(c, 'playing'), 15000, 'suena en el equipo de Carla')
    const [xa, xc] = [await reproductor(a), await reproductor(c)]
    if (xa.n !== xc.n || Math.abs(xa.pos - xc.pos) > 5) throw new Error(`Carla no entra en el mismo punto: ${xa.pos} / ${xc.pos}`)
    ok(`Carla llega tarde: recibe la cola y entra donde va la música (${xc.pos.toFixed(0)} s)`)

    // Saltar a la corta (la última): al acabar, la cola se agota y todos paran
    await a.page.locator('.music-dock .mu-queue .mu-q').nth(1).click()
    await todos([a, b, c], async (p) => { const r = await reproductor(p); return r && r.dur === 6 && r.st !== 'loading' }, 15000, 'todos cargan la corta')
    await todos([a, b, c], async (p) => (await p.page.locator('.music-dock .mu-empty b').textContent().catch(() => '')) === 'Se acabó la cola', 30000, 'se acaba la cola')
    await todos([a, b, c], async (p) => { const r = await reproductor(p); return r && r.st === 'none' }, 10000, 'los reproductores paran')
    ok('saltar a una canción desde la cola la pone en los tres; al acabar la última, todos paran a la vez')

    // Añadir con la cola agotada vuelve a arrancar para todos los que escuchan
    await pegar(b, MEDIA)
    await todos([a, b, c], (p) => en(p, 'playing'), 15000, 'vuelve a sonar')
    await pulsar(a, 'next')
    await todos([a, b, c], async (p) => (await p.page.locator('.music-dock .mu-empty b').textContent().catch(() => '')) === 'Se acabó la cola', 15000, 'siguiente agota la cola')
    ok('añadir con la cola agotada vuelve a sonar para todos; «siguiente» en la última la agota')

    // Casos de error
    await pegar(a, ERROR)
    await a.page.locator('.toast', { hasText: /no permite reproducirlo|ya no existe/ }).waitFor({ timeout: 15000 })
    await todos([a, b, c], async (p) => (await p.page.locator('.music-dock .mu-empty b').textContent().catch(() => '')) === 'Se acabó la cola', 15000, 'el vídeo roto se salta solo')
    ok('un vídeo que YouTube no deja reproducir avisa y se salta solo')
    const antes = await cola(a)
    if (!watch) { // con el motor «watch» da igual que el dueño no permita incrustar
      await pegar(a, NOINCRUSTA)
      await a.page.locator('.toast', { hasText: 'no permite reproducir ese vídeo' }).waitFor({ timeout: 10000 })
    }
    await a.page.fill('.music-dock .mu-add input', 'https://ejemplo.com/hola')
    await a.page.keyboard.press('Enter')
    await a.page.locator('.toast', { hasText: 'no es de un vídeo ni de una lista' }).waitFor({ timeout: 5000 })
    if ((await cola(a)) !== antes) throw new Error('no debía entrar nada en la cola')
    ok('un vídeo que no se puede incrustar y un enlace que no es de YouTube se rechazan al añadir, sin tocar la cola')

    // Buscar por nombre: unas palabras (no un enlace) dan resultados y al pulsar uno se añade para todos
    await a.page.fill('.music-dock .mu-add input', 'una canción cualquiera')
    await a.page.keyboard.press('Enter')
    await a.page.locator('.music-dock .mu-results .mu-q.res').first().waitFor({ timeout: 10000 })
    if ((await count(a, '.music-dock .mu-results .mu-q.res')) !== 3) throw new Error('la búsqueda debía dar 3 resultados')
    const antesBusca = await cola(a)
    await a.page.locator('.music-dock .mu-results .mu-q.res').nth(0).click()
    await todos([a, b, c], async (p) => (await cola(p)) === antesBusca + 1, 15000, 'el resultado llega a las tres colas')
    await a.page.locator('.music-dock .mu-results .mu-q.res.added').waitFor({ timeout: 5000 })
    ok('buscar por nombre: salen resultados y al pulsar uno se añade para todos (y queda marcado como añadido)')

    // Una lista de reproducción entera
    const antesLista = await cola(a)
    await a.page.fill('.music-dock .mu-add input', 'https://www.youtube.com/playlist?list=PLabcdefghijklmnopqr')
    await a.page.keyboard.press('Enter')
    await a.page.locator('.toast', { hasText: 'Añadidas 3 canciones' }).waitFor({ timeout: 10000 })
    await todos([a, b, c], async (p) => (await cola(p)) === antesLista + 3, 15000, 'la lista llega a las tres colas')
    ok('un enlace de lista de reproducción añade todas sus canciones de una vez')

    // Ensordecer silencia la música; el volumen es de cada uno
    await pegar(a, 'Larga000002')
    await todos([a, b, c], (p) => en(p, 'playing'), 15000, 'suena la segunda larga')
    await b.page.evaluate(async () => { const { voice } = await import('/voice.js'); voice.toggleDeafen() })
    await waitFor(async () => (await reproductor(b)).mute === true, 5000, 'Beto, ensordecido, no oye la música')
    if ((await reproductor(a)).mute) throw new Error('la música de Ana no debía silenciarse')
    await b.page.evaluate(async () => { const { voice } = await import('/voice.js'); voice.toggleDeafen() })
    await waitFor(async () => (await reproductor(b)).mute === false, 5000, 'Beto vuelve a oír la música')
    await b.page.evaluate(() => { const s = document.querySelector('.mu-vol'); s.value = 30; s.dispatchEvent(new Event('input')) })
    await waitFor(async () => (await reproductor(b)).vol === 30, 5000, 'el volumen de Beto')
    if ((await reproductor(a)).vol === 30) throw new Error('el volumen es personal')
    ok('ensordecer silencia la música de quien se ensordece; el volumen es de cada uno')

    // Dos personas añaden a la vez: no se pierde ninguna
    const n0 = await cola(a)
    await Promise.all([pegar(a, 'Larga000003'), pegar(b, 'Larga000004')])
    await todos([a, b, c], async (p) => (await cola(p)) === n0 + 2, 15000, 'las dos canciones están en las tres colas')
    const orden = await Promise.all([a, b, c].map((p) => p.page.locator('.music-dock .mu-queue .mu-q').evaluateAll((els) => els.map((e) => e.dataset.n).join(','))))
    if (new Set(orden).size !== 1) throw new Error('las colas no coinciden: ' + orden.join(' | '))
    ok('dos personas añaden a la vez: las dos canciones llegan y las tres colas quedan idénticas')

    // Dejar de escuchar solo apaga lo propio; colgar apaga la música y cierra el reproductor
    await pulsar(c, 'listen')
    await waitFor(async () => (await reproductor(c))?.st === 'none', 8000, 'Carla deja de escuchar')
    if (!(await en(a, 'playing')) || !(await en(b, 'playing'))) throw new Error('los demás debían seguir escuchando')
    await a.page.locator('.callpanel button[aria-label="Desconectar"]').click()
    await waitFor(async () => (await reproductor(a)) === null && (await panel(a).count()) === 0, 10000, 'al colgar se cierra el reproductor de Ana')
    if (!(await en(b, 'playing'))) throw new Error('Beto debía seguir escuchando')
    ok('dejar de escuchar solo apaga la música propia; colgar cierra el reproductor y el panel')
  } catch (e) {
    await capturarFallo('e2e2-musica')
    throw e
  } finally {
    await close()
    await net.testnet.destroy().catch(() => {})
  }
}

/** Inactividad en una llamada, con la aplicación real y tiempos cortos (el sistema "lleva horas inactivo" por HUMBLECHAT_FAKE_IDLE). */
async function afk() {
  const net = await startNet()
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  const tiempos = { muteMs: 2500, leaveMs: 7000, warnMs: 2500, tickMs: 250, ignoreSpeech: true, backMs: 1500 }
  const entrar = (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click()
  const enLlamada = (p) => p.page.locator('.callpanel').count().then((n) => n > 0)
  const silenciado = (p) => p.page.locator('.round[aria-label^="Activar micrófono"]').count().then((n) => n > 0)
  try {
    console.log('Inactividad en una llamada (AFK)')
    // 1. El sistema lleva horas sin actividad: primero se silencia, luego avisa y por fin sale de la llamada
    let a = await launch(net, 'Ana', { env: { HUMBLECHAT_FAKE_IDLE: '99999' } }); apps.push(a)
    await a.page.evaluate((t) => localStorage.setItem('hc.dbg', JSON.stringify({ afk: t })), tiempos)
    await a.page.reload(); await a.page.waitForSelector('.sb-header')
    await entrar(a)
    await waitFor(() => enLlamada(a), 10000, 'Ana entra en la llamada')
    if (await silenciado(a)) throw new Error('no debería entrar silenciada')
    await waitFor(() => silenciado(a), 15000, 'se silencia por inactividad')
    if (!(await enLlamada(a))) throw new Error('al silenciar no debe salir de la llamada')
    ok('con el sistema inactivo, a los 30 min (aquí 2,5 s) se silencia y sigue en la llamada')
    await waitFor(async () => (await a.page.locator('.toast', { hasText: 'saldrás de la llamada' }).count()) > 0, 15000, 'aviso antes de salir')
    ok('avisa antes de sacarte de la llamada')
    await waitFor(async () => !(await enLlamada(a)), 20000, 'sale de la llamada')
    await waitFor(async () => (await a.page.locator('.toast', { hasText: 'Has salido de la llamada' }).count()) > 0, 5000, 'aviso de que salió')
    ok('a la hora (aquí 7 s) sin actividad sale de la llamada y se lo dice')
    await close()

    // 2. El sistema está activo (el usuario hace otras cosas): no se silencia ni se le echa, aunque la ventana esté quieta
    a = await launch(net, 'Ana', { env: { HUMBLECHAT_FAKE_IDLE: '0' } }); apps.push(a)
    await a.page.evaluate((t) => localStorage.setItem('hc.dbg', JSON.stringify({ afk: t })), tiempos)
    await a.page.reload(); await a.page.waitForSelector('.sb-header')
    await entrar(a)
    await waitFor(() => enLlamada(a), 10000, 'Ana entra en la llamada')
    await sleep(tiempos.leaveMs + 4000)
    if (!(await enLlamada(a))) throw new Error('con el sistema activo no se debe salir de la llamada')
    if (await silenciado(a)) throw new Error('con el sistema activo no se debe silenciar')
    ok('si el sistema está en uso (juegas o trabajas en otra ventana), no se silencia ni se te echa')
    await close()

    // 3. Sin poder saber la actividad del sistema (null): se puede silenciar pero nunca echar
    a = await launch(net, 'Ana', { env: { HUMBLECHAT_FAKE_IDLE: 'no-se' } }); apps.push(a)
    await a.page.evaluate((t) => localStorage.setItem('hc.dbg', JSON.stringify({ afk: { ...t, ignoreInput: false } })), tiempos)
    await a.page.reload(); await a.page.waitForSelector('.sb-header')
    await entrar(a)
    await waitFor(() => enLlamada(a), 10000, 'Ana entra en la llamada')
    await waitFor(() => silenciado(a), 15000, 'se silencia aunque no se sepa lo del sistema')
    await sleep(tiempos.leaveMs + 4000)
    if (!(await enLlamada(a))) throw new Error('sin saber lo del sistema no se debe echar a nadie')
    ok('si el escritorio no dice cuánto lleva inactivo, se silencia pero nunca se echa de la llamada')
  } catch (e) {
    await capturarFallo('e2e2-afk')
    throw e
  } finally {
    await close()
    await net.testnet.destroy().catch(() => {})
  }
}

/** Varias salas a la vez, cada una con su historial. */
async function salas() {
  const net = await startNet()
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  const rail = (p) => p.page.locator('.rail-item[data-room]')
  const say = async (p, t) => { await p.page.fill('.composer textarea', t); await p.page.keyboard.press('Enter') }
  const texts = (p) => p.page.locator('.msg').allTextContents()
  const openRoomTab = async (p) => { await p.page.locator('.up-btns .icon-btn').last().click(); await p.page.locator('.st-item', { hasText: 'Sala' }).click(); await p.page.waitForSelector('.fp') }
  try {
    console.log('Varias salas a la vez, con el historial separado')
    const ana = await launch(net, 'Ana'); apps.push(ana)
    let beto = await launch(net, 'Beto', { noKey: true, ready: '.setup' }); apps.push(beto)
    await beto.page.fill('#code', formatCode(net.key)); await beto.page.click('#join')
    await beto.page.waitForSelector('.sb-header', { timeout: 20000 })
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2, 25000, 'se ven')
    if ((await rail(beto).count()) !== 1) throw new Error('debería haber una sala')
    await say(ana, 'mensaje de la sala vieja')
    await waitFor(async () => (await texts(beto)).some((t) => t.includes('mensaje de la sala vieja')), 15000, 'llega a Beto')
    ok('Beto entra en la primera sala con el código y recibe lo de Ana')

    // Beto crea una sala nueva: el modal genera el código y entra en ella
    await openRoomTab(beto)
    await beto.page.locator('.btn', { hasText: 'Añadir otra sala' }).click()
    await beto.page.locator('.seg-item', { hasText: 'Crear una sala nueva' }).click()
    await beto.page.fill('.modal input.text >> nth=0', 'Los del fútbol')
    await beto.page.locator('.modal .btn', { hasText: 'Generar código' }).click()
    await beto.page.waitForSelector('.modal .code-box code')
    const newCode = (await beto.page.textContent('.modal .code-box code')).trim()
    await beto.page.locator('.modal .btn.green').click()
    await beto.page.waitForSelector('.sb-header', { timeout: 20000 })
    await waitFor(async () => (await rail(beto).count()) === 2, 10000, 'dos salas en la barra')
    if (!(await beto.page.locator('.sb-name').textContent()).includes('Los del fútbol')) throw new Error('la sala nueva debería llamarse como se pidió')
    if ((await texts(beto)).some((t) => t.includes('mensaje de la sala vieja'))) throw new Error('el historial de la sala vieja aparece en la nueva')
    ok('crear una sala nueva: aparece en la barra, con su nombre, vacía y sin el historial de la otra')

    // Seguir conectado a la vieja en segundo plano: Ana lo ve en línea y lo que escribe cuenta como no leído
    if ((await count(ana, '.member:not(.offline)')) !== 2) throw new Error('Ana debería seguir viendo a Beto: sigue conectado a la sala vieja')
    await say(ana, 'otro mensaje mientras estás en la otra sala')
    await waitFor(async () => (await beto.page.locator('.rail-item.unread[data-room]').count()) === 1, 15000, 'no leído en segundo plano')
    ok('en la sala que no estás viendo sigues conectado: los amigos te ven y los mensajes cuentan como no leídos')

    // Lo de una sala no llega a la otra
    await say(beto, 'secreto del fútbol')
    await sleep(2500)
    if ((await texts(ana)).some((t) => t.includes('secreto del fútbol'))) throw new Error('lo de la sala nueva llegó a la vieja')
    ok('lo escrito en la sala nueva no llega a la vieja')

    // Volver a la vieja: el historial sigue ahí y ya no hay no leídos
    await rail(beto).first().click()
    await beto.page.waitForSelector('.sb-header', { timeout: 20000 })
    await waitFor(async () => (await texts(beto)).some((t) => t.includes('otro mensaje mientras estás')), 15000, 'historial de la sala vieja')
    if ((await texts(beto)).some((t) => t.includes('secreto del fútbol'))) throw new Error('lo de la sala nueva aparece en la vieja')
    if ((await beto.page.locator('.rail-item.unread[data-room]').count()) !== 0) throw new Error('debería haberse limpiado lo no leído')
    ok('volver a la sala vieja: su historial está entero, sin lo de la otra, y sin no leídos')

    // El tercer amigo entra a la sala nueva con el código: la sala tiene votaciones, así que no ve nada hasta que su creador lo admita
    const carla = await launch(net, 'Carla', { noKey: true, ready: '.setup' }); apps.push(carla)
    await carla.page.fill('#code', newCode); await carla.page.click('#join')
    await carla.page.waitForSelector('.sb-header', { timeout: 20000 })
    await carla.page.waitForSelector('.pending-wall', { timeout: 20000 })
    await sleep(2500)
    if ((await texts(carla)).length !== 0) throw new Error('quien aún no ha sido admitido no debe ver nada de la sala')
    await rail(beto).nth(1).click() // Beto, que creó la sala nueva, mira esa sala y vota la entrada
    await beto.page.waitForSelector('.sb-header', { timeout: 20000 })
    await beto.page.locator('.gov-btn').click()
    await beto.page.locator('.gov-card', { hasText: 'Carla quiere entrar' }).locator('.btn', { hasText: 'Admitir' }).click({ timeout: 20000 })
    await beto.page.locator('.modal.wide .btn', { hasText: 'Cerrar' }).click()
    await waitFor(async () => (await texts(carla)).some((t) => t.includes('secreto del fútbol')), 30000, 'Carla recibe el historial de la sala nueva al ser admitida')
    if ((await texts(carla)).some((t) => t.includes('mensaje de la sala vieja'))) throw new Error('Carla recibió el historial de otra sala')
    ok('quien entra en la sala nueva no ve nada hasta que lo admiten; entonces recibe su historial y nada de la otra')

    // Reiniciar: las dos salas siguen y la activa se recuerda
    await beto.app.close()
    beto = await launch(net, 'Beto', { profile: beto.profile, noKey: true }); apps.push(beto)
    await waitFor(async () => (await rail(beto).count()) === 2, 15000, 'las dos salas tras reiniciar')
    ok('al reiniciar la aplicación siguen las dos salas')

    // Salir de la sala nueva (borrando su historial)
    await rail(beto).nth(1).click({ button: 'right' })
    await beto.page.locator('.ctx-item', { hasText: 'Salir de la sala' }).click()
    await beto.page.locator('label.check input').check()
    await beto.page.locator('.modal .btn.danger').click()
    await waitFor(async () => (await rail(beto).count()) === 1, 15000, 'queda una sala')
    await beto.page.waitForSelector('.sb-header', { timeout: 20000 })
    if (!(await texts(beto)).some((t) => t.includes('mensaje de la sala vieja'))) throw new Error('debería quedar en la sala vieja con su historial')
    ok('salir de una sala (borrando su historial) deja la otra intacta')

    // Actualizar desde una versión anterior: historial en data/, llave en group.key y sin rooms.json
    const prev = await launch(net, 'Dani'); apps.push(prev) // con la llave por entorno, como antes de las salas múltiples
    await say(prev, 'historial de antes de actualizar')
    await waitFor(async () => (await texts(prev)).some((t) => t.includes('historial de antes')), 10000, 'se guarda')
    await prev.app.close()
    fs.writeFileSync(path.join(prev.profile, 'group.key'), net.key + '\n') // el formato de llave de antes
    // y el historial en claro, como lo dejaba la versión anterior (sin cifrado)
    const logFile = path.join(prev.profile, 'data', 'log', 'events.jsonl')
    const enClaro = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => vault.openLine(l).text).join('\n') + '\n'
    fs.writeFileSync(logFile, enClaro)
    const upd = await launch(net, 'Dani', { profile: prev.profile, noKey: true }); apps.push(upd)
    await waitFor(async () => (await texts(upd)).some((t) => t.includes('historial de antes de actualizar')), 15000, 'el historial de antes sigue ahí')
    const reg = readRooms(prev.profile)
    if (reg.rooms.length !== 1 || reg.rooms[0].dir !== 'data') throw new Error('la sala de antes debería conservar su carpeta data: ' + JSON.stringify(reg.rooms))
    const ahora = fs.readFileSync(logFile, 'utf8')
    if (ahora.includes('historial de antes')) throw new Error('el historial de antes debería haberse cifrado al actualizar')
    if (!ahora.split('\n').filter(Boolean).every((l) => l.startsWith('~'))) throw new Error('todas las líneas del historial deberían estar cifradas')
    if (fs.existsSync(path.join(prev.profile, 'group.key'))) throw new Error('la llave en claro (group.key) debería haberse borrado al pasarla a rooms.json cifrado')
    ok('actualizar desde una versión anterior: la sala de siempre conserva su historial (ahora cifrado) y su llave deja de estar en claro')
  } catch (e) {
    await capturarFallo('e2e2-salas')
    throw e
  } finally {
    await close()
    await net.testnet.destroy().catch(() => {})
  }
}

/**
 * Votaciones de la sala sin ningún administrador: entrar se vota, el representante solo vota por quien no está conectado,
 * callar, levantar y echar (con cambio de llave), todo con tres instancias reales y plazos cortos.
 */
async function gobierno() {
  const net = await startNet()
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  const GOV = JSON.stringify({ cfg: { TURN_MS: 1500 }, tickMs: 400, constituteMs: 500, offlineMs: 2000 })
  const opts = { noKey: true, ready: '.setup', env: { HUMBLECHAT_GOV: GOV } }
  const texts = (p) => p.page.locator('.msg').allTextContents()
  const view = (p) => p.page.evaluate(() => window.humble.govView())
  const row = (p, name) => p.page.locator('.member', { hasText: name })
  const tags = async (p, name) => (await row(p, name).locator('.m-tag').allTextContents()).join()
  const enter = async (p, code) => { await p.page.fill('#code', code); await p.page.click('#join'); await p.page.waitForSelector('.sb-header', { timeout: 20000 }) }
  const openPanel = async (p) => { await p.page.locator('.gov-btn').click(); await p.page.waitForSelector('.modal.wide') }
  const closePanel = async (p) => { await p.page.locator('.modal.wide .btn', { hasText: 'Cerrar' }).click() }
  const profile = async (p, name) => { await row(p, name).first().click(); await p.page.waitForSelector('.profile-card') }
  /** Abre la votación desde el perfil de `name`: kind = texto del botón («Callar», «Echar»…) y, si se pide, la duración. */
  const propose = async (p, name, kind, dur) => {
    await profile(p, name)
    await p.page.locator('.profile-card .btn', { hasText: 'Proponer una sanción' }).click()
    await p.page.locator('.gov-kinds .seg-item', { hasText: kind }).click()
    if (dur) await p.page.locator('.modal select').selectOption({ label: dur })
    await waitFor(async () => !(await p.page.locator('.modal .btn.brand', { hasText: 'Abrir la votación' }).isDisabled()), 8000, 'botón de abrir votación')
    await p.page.locator('.modal .btn.brand', { hasText: 'Abrir la votación' }).click()
    await p.page.waitForSelector('.modal', { state: 'detached', timeout: 8000 })
  }
  const vote = async (p, text, label = 'A favor') => {
    await openPanel(p)
    const card = p.page.locator('.gov-card', { hasText: text })
    await card.waitFor({ timeout: 15000 })
    await card.locator('.btn', { hasText: label }).click()
    await closePanel(p)
  }
  const locked = (p) => p.page.locator('.composer textarea:disabled').count()
  const entry = (v, name) => v.proposals.find((x) => x.s === 'admitir' && x.status === 'open' && x.w === name)
  const idOf = async (p) => (await view(p)).me_id
  try {
    console.log('Votaciones de la sala: sin administradores, decide la mayoría')
    // Ana crea la sala (ella constituye las votaciones) y se ve el botón de Votaciones
    const ana = await launch(net, 'Ana', opts); apps.push(ana)
    await ana.page.click('#create')
    await ana.page.waitForSelector('#created:not(.hidden)')
    await ana.page.click('#go')
    await ana.page.waitForSelector('.sb-header', { timeout: 20000 })
    await waitFor(async () => (await view(ana)).governed, 10000, 'votaciones activas')
    await ana.page.waitForSelector('.gov-btn')
    ok('quien crea la sala activa las votaciones, sin ningún administrador')

    // Beto llega con el código de la sala y nada más: pide entrar solo, NO ve ni escribe nada y entra cuando Ana lo vota
    await say(ana, 'secreto de la sala')
    const code = (await ana.page.evaluate(() => window.humble.roomInfo())).code
    if (!/^([0-9a-f]{8}-){7}[0-9a-f]{8}$/.test(code)) throw new Error('el código de sala debería ser el de siempre (64 caracteres): ' + code)
    const beto = await launch(net, 'Beto', opts); apps.push(beto)
    await enter(beto, code)
    const betoId = await idOf(beto)
    await waitFor(async () => !!entry(await view(ana), betoId), 20000, 'llega la petición de entrada de Beto')
    // Quien espera entrar NO se conecta con nadie (así no ve ninguna IP): ni él ve a Ana ni Ana lo ve conectado; solo llega su petición
    if ((await count(ana, '.member:not(.offline)')) !== 1) throw new Error('Beto no debería figurar como conectado mientras espera')
    if ((await (await view(beto)).me.role) === 'miembro') throw new Error('Beto aún no es miembro')
    await beto.page.waitForSelector('.pending-wall', { timeout: 20000 })
    await sleep(2500)
    if ((await texts(beto)).length !== 0) throw new Error('quien aún no es miembro no debe ver ningún mensaje')
    if (await beto.page.locator('.pending-wall').count() !== 1 || !(await beto.page.locator('.pending-wall').textContent()).includes('Esperando a que te admitan')) throw new Error('debería ver solo la pantalla de espera')
    if ((await count(beto, '.member')) !== 0) throw new Error('quien aún no es miembro no debe ver a nadie de la sala')
    // Y no está conectado con NADIE: sin conexión no hay dirección (IP) que ver, ni de él para Ana ni de Ana para él
    const conn = (p) => p.app.evaluate(() => { const n = globalThis.__hcNode; return n ? { swarm: n.swarm.connections.size, peers: n.peers.size, all: n.all.size } : null })
    const cb = await conn(beto); const ca = await conn(ana)
    if (!cb || cb.swarm !== 0 || cb.peers !== 0 || cb.all !== 0) throw new Error('quien espera entrar no debe tener ninguna conexión: ' + JSON.stringify(cb))
    if (!ca || ca.swarm !== 0) throw new Error('Ana no debe tener conexión con quien espera entrar: ' + JSON.stringify(ca))
    ok('mientras espera, Beto no tiene ninguna conexión con nadie (ni Ana con él): nadie ve ninguna dirección')
    await waitFor(async () => (await ana.page.locator('.toast', { hasText: 'Beto quiere entrar' }).count()) >= 1, 15000, 'aviso a Ana de que Beto quiere entrar')
    await vote(ana, 'Beto quiere entrar', 'Admitir')
    await waitFor(async () => (await view(beto)).me.role === 'miembro', 90000, 'Beto es miembro (conecta solo al admitirlo)')
    await waitFor(async () => (await beto.page.locator('.pending-wall').count()) === 0, 30000, 'se quita la pantalla de espera')
    await waitFor(async () => (await texts(beto)).some((t) => t.includes('secreto de la sala')), 30000, 'al entrar ve lo que ya había')
    await beto.page.waitForSelector('.gov-digest', { timeout: 20000 })
    if (!(await beto.page.locator('.gov-digest').textContent()).includes('Te han admitido')) throw new Error('el resumen debería decirle que lo han admitido')
    await beto.page.locator('.modal .btn.brand', { hasText: 'Entendido' }).click()
    await waitFor(async () => !(await tags(ana, 'Beto')).includes('pendiente'), 10000, 'se quita la etiqueta')
    ok('quien llega con el código pide entrar solo y no ve ni escribe nada hasta que los miembros lo votan; entonces entra y ve lo que había')

    // Carla llega también: con dos miembros hacen falta los dos votos (más de la mitad de dos)
    const carla = await launch(net, 'Carla', opts); apps.push(carla)
    await enter(carla, code)
    const carlaId = await idOf(carla)
    await waitFor(async () => !!entry(await view(beto), carlaId), 20000, 'la petición de Carla llega a Beto')
    await carla.page.waitForSelector('.pending-wall', { timeout: 20000 })
    for (const m of [ana, beto]) await waitFor(async () => (await m.page.locator('.toast', { hasText: 'Carla quiere entrar' }).count()) >= 1, 15000, 'un aviso para cada miembro')
    await vote(ana, 'Carla quiere entrar', 'Admitir')
    await sleep(2000)
    if ((await view(carla)).me.role !== 'pendiente') throw new Error('con un solo voto de dos miembros no debería entrar')
    await vote(beto, 'Carla quiere entrar', 'Admitir')
    await waitFor(async () => (await view(carla)).me.role === 'miembro', 90000, 'Carla es miembro (conecta sola al admitirla)')
    await carla.page.waitForSelector('.gov-digest', { timeout: 20000 })
    await carla.page.locator('.modal .btn.brand', { hasText: 'Entendido' }).click()
    ok('cada persona que llega necesita más de la mitad de los miembros: con dos miembros no basta un voto, y cada petición avisa a todos')

    // Beto elige a Ana como representante. Con Beto conectado, el voto de Ana NO cuenta por él
    await openPanel(beto)
    await beto.page.locator('.gov-rep select').selectOption({ label: 'Ana' })
    const anaId = await idOf(ana)
    await waitFor(async () => (await view(ana)).members.find((m) => m.id === betoId)?.delegate === anaId, 15000, 'Ana ve a su representado')
    await closePanel(beto)
    await propose(ana, 'Carla', 'Callar', '10 minutos')
    const cal = async (p) => (await view(p)).proposals.find((x) => x.s === 'callar')
    await waitFor(async () => !!(await cal(beto)), 15000, 'la votación llega a Beto')
    await sleep(4500) // más que el tiempo sin conexión exigido, con Beto conectado
    if ((await cal(ana)).status !== 'open' || (await cal(ana)).yes !== 1) throw new Error('el representante no debe votar por quien está conectado: ' + JSON.stringify(await cal(ana)))
    if ((await locked(carla)) !== 0) throw new Error('Carla no debería estar callada todavía')
    await openPanel(beto) // Beto conectado: la tarjeta le pide su voto, no el de su representante
    const mine = await beto.page.locator('.gov-card', { hasText: 'Callar a Carla' }).textContent()
    if (!mine.includes('Mientras estés conectado, vota tú')) throw new Error('a Beto debería decirle que vote él: ' + mine)
    await closePanel(beto)
    ok('con el representado conectado, el representante no vota por él: la votación sigue abierta esperando su voto')

    // Beto se desconecta: pasado un rato, el voto de Ana cuenta también por él y se aprueba sin esperarle
    await beto.app.close()
    apps.splice(apps.indexOf(beto), 1)
    await waitFor(async () => (await locked(carla)) === 1, 30000, 'el voto de Ana pasa a contar por Beto ausente y Carla queda callada')
    if (!(await carla.page.locator('.composer textarea').getAttribute('placeholder')).includes('callado')) throw new Error('el aviso de Carla debería decir que la han callado')
    ok('con el representado sin conexión, su representante vota por él y la decisión sale sin esperarle')

    // Beto vuelve y se le cuenta lo que pasó
    const beto2 = await launch(net, 'Beto', { profile: beto.profile, noKey: true, env: { HUMBLECHAT_GOV: GOV } }); apps.push(beto2)
    await beto2.page.waitForSelector('.gov-digest', { timeout: 20000 })
    const digest = await beto2.page.locator('.gov-digest').textContent()
    if (!digest.includes('Aprobada') || !digest.includes('Callar a Carla') || !digest.includes('Ana votó a favor por ti mientras no estabas conectado')) throw new Error('el resumen debería contar la decisión y el voto de su representante: ' + digest)
    await beto2.page.locator('.modal .btn.brand', { hasText: 'Entendido' }).click()
    ok('al volver, «mientras no estabas» cuenta la decisión y que su representante votó por él')

    // Levantar la mordaza: Beto propone, Ana vota a favor a mano
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 3, 30000, 'Beto vuelve a verse')
    await propose(beto2, 'Carla', 'Levantar la mordaza')
    await vote(ana, 'Levantar la mordaza')
    await waitFor(async () => (await locked(carla)) === 0, 20000, 'Carla vuelve a poder escribir')
    await say(carla, 'ya puedo hablar')
    await waitFor(async () => (await texts(ana)).some((t) => t.includes('ya puedo hablar')), 15000, 'Carla escribe otra vez')
    ok('levantar la sanción también se vota; con la mayoría, Carla vuelve a escribir')

    // Echar a Carla: Beto sigue teniendo a Ana de representante pero está conectado, así que tiene que votar él
    await propose(ana, 'Carla', 'Echar')
    await sleep(4500)
    const ech = async (p) => (await view(p)).proposals.find((x) => x.s === 'echar')
    if ((await ech(ana)).status !== 'open') throw new Error('con Beto conectado, la votación de echar no debe cerrarse sin su voto')
    await vote(beto2, 'Echar a Carla')
    await carla.page.waitForSelector('.modal', { timeout: 20000 })
    if (!(await carla.page.locator('.modal h2').textContent()).includes('echado')) throw new Error('Carla debería ver que la han echado')
    await carla.page.locator('.modal .btn.link').click() // seguir viendo el historial
    await waitFor(async () => (await locked(carla)) === 1, 10000, 'compositor bloqueado al expulsarla')
    await waitFor(() => readRooms(ana.profile).rooms[0].epoch === 1, 40000, 'Ana guarda la llave nueva')
    await waitFor(() => readRooms(beto.profile).rooms[0].epoch === 1, 40000, 'Beto guarda la llave nueva')
    const reg = readRooms(ana.profile).rooms[0]
    if (reg.key === parseCode(code) || reg.oldKeys.length !== 1) throw new Error('la llave debería haber cambiado y quedar la anterior en gracia: ' + JSON.stringify(reg))
    await sleep(2500)
    await say(ana, 'ya sin Carla en la sala')
    await waitFor(async () => (await texts(beto2)).some((t) => t.includes('ya sin Carla en la sala')), 30000, 'Beto sigue recibiendo con la llave nueva')
    await sleep(2500)
    const seen = await texts(carla)
    if (seen.some((t) => t.includes('ya sin Carla en la sala'))) throw new Error('Carla no debería recibir nada tras ser echada')
    if (!seen.some((t) => t.includes('ya puedo hablar'))) throw new Error('lo que Carla ya tenía debería seguir en su equipo')
    ok('echar se vota (con el representado conectado vota él): la llave cambia sola, Ana y Beto siguen hablando y Carla se queda con lo que ya tenía, sin lo nuevo')

    // Reglas de la sala: todo permitido de entrada; prohibir algo se vota y las dos aplicaciones lo cumplen
    if ((await view(ana)).policy.musica !== true) throw new Error('de entrada todo debe estar permitido')
    await openPanel(ana)
    if ((await ana.page.locator('[data-rule]').count()) !== 5) throw new Error('el panel debería listar las cinco reglas')
    await ana.page.locator('[data-rule="musica"] .btn').click()
    await ana.page.locator('.modal .btn.brand', { hasText: 'Abrir la votación' }).click()
    await closePanel(ana).catch(() => {})
    await vote(beto2, 'No permitir escuchar música juntos')
    await waitFor(async () => (await view(ana)).policy.musica === false && (await view(beto2)).policy.musica === false, 30000, 'la regla entra en vigor en los dos')
    await openPanel(ana)
    if ((await ana.page.locator('[data-rule="musica"]').getAttribute('data-allowed')) !== '0') throw new Error('el panel debería decir que no está permitido')
    await closePanel(ana)
    ok('reglas de la sala: las cinco empiezan permitidas; prohibir «escuchar juntos» se vota, entra en vigor en los dos y el panel lo refleja')
  } catch (e) {
    for (const p of apps) { // qué capas (modales) había abiertas en cada instancia: si algo tapa la interfaz, aquí se ve cuál
      try { console.error(`Capas abiertas en ${p.name}:`, JSON.stringify(await p.page.$$eval('.layer', (els) => els.map((x) => `${x.className} → ${x.textContent.trim().slice(0, 300)}`)))) } catch {}
    }
    await capturarFallo('e2e2-gobierno')
    throw e
  } finally {
    await close()
    await net.testnet.destroy().catch(() => {})
  }
}

/** Cifrado en reposo con el llavero de verdad (sin la clave de pruebas): lo guardado no se lee y todo vuelve al reabrir. */
async function cifrado() {
  const net = await startNet()
  const apps = []
  try {
    console.log('Cifrado en reposo: nada legible en disco')
    const secreto = 'texto-secreto-' + crypto.randomBytes(5).toString('hex')
    let ana = await launch(net, 'Ana', { realVault: true }); apps.push(ana)
    await say(ana, secreto)
    await waitFor(async () => (await ana.page.locator('.msg').allTextContents()).some((t) => t.includes(secreto)), 10000, 'se escribe')
    await sleep(500)
    await ana.app.close()
    apps.length = 0
    const todos = []
    const rec = (p) => { for (const f of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, f.name); f.isDirectory() ? rec(q) : todos.push(q) } }
    rec(path.join(ana.profile, 'data'))
    for (const f of todos) {
      const bytes = fs.readFileSync(f)
      if (bytes.includes(Buffer.from(secreto))) throw new Error(`${path.relative(ana.profile, f)} tiene el mensaje en claro`)
      if (path.basename(f) === 'identity.json' && bytes.includes(Buffer.from('seed'))) throw new Error('identity.json tiene la clave de identidad en claro')
    }
    const log = fs.readFileSync(path.join(ana.profile, 'data', 'log', 'events.jsonl'), 'utf8').split('\n').filter(Boolean)
    if (!log.length || !log.every((l) => l.startsWith('~'))) throw new Error('el historial debería estar cifrado línea a línea')
    if (!fs.existsSync(path.join(ana.profile, 'vault.bin'))) throw new Error('debería haberse creado la clave en vault.bin')
    ok('historial e identidad ilegibles en disco, con la clave creada sola')
    ana = await launch(net, 'Ana', { profile: ana.profile, realVault: true }); apps.push(ana)
    await waitFor(async () => (await ana.page.locator('.msg').allTextContents()).some((t) => t.includes(secreto)), 15000, 'el historial vuelve al reabrir')
    ok('al volver a abrir la aplicación, el historial se lee sin que el usuario haga nada')
  } catch (e) {
    await capturarFallo('e2e2-cifrado')
    throw e
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Copia de seguridad de la cuenta: se guarda desde Ajustes, y en otro equipo (perfil nuevo, otra clave de disco) se restaura desde la bienvenida. */
async function copia() {
  const net = await startNet()
  const apps = []
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bk-')), 'cuenta.humblebackup')
  const seedOf = (profile) => vault.readJson(path.join(profile, 'data', 'identity.json'), 'identity').seed
  try {
    console.log('Copia de seguridad de la cuenta')
    const ana = await launch(net, 'Ana', { env: { HUMBLECHAT_BACKUP_FILE: file } }); apps.push(ana)
    const amigo = crypto.randomBytes(32).toString('hex')
    await ana.page.evaluate(async (id) => { const { state } = await import('./state.js'); state.verified = { [id]: 1700000000000 } }, amigo) // una verificación hecha antes
    await ana.page.locator('.up-btns .icon-btn').last().click()
    await ana.page.locator('.st-item', { hasText: 'Mi cuenta' }).click()
    if (!/Aún no has hecho ninguna copia/.test(await ana.page.textContent('.st-content'))) throw new Error('debería avisar de que no hay copia')
    await ana.page.locator('.st-content .btn', { hasText: 'Guardar una copia' }).click()
    await ana.page.waitForSelector('.backup-phrase')
    const phrase = (await ana.page.textContent('.backup-phrase')).trim()
    if (!/^([A-Z2-9]{4}-){4}[A-Z2-9]{4}$/.test(phrase)) throw new Error('la frase propuesta no tiene el formato esperado: ' + phrase)
    await ana.page.locator('.modal .btn.brand', { hasText: 'Guardar archivo' }).click()
    await waitFor(async () => fs.existsSync(file), 10000, 'se escribe la copia')
    await waitFor(async () => /Última copia/.test(await ana.page.textContent('.st-content')), 5000, 'Ajustes cuenta la última copia')
    const bytes = fs.readFileSync(file)
    const seedAna = seedOf(ana.profile)
    if (!bytes.subarray(0, 4).equals(Buffer.from('HCK1'))) throw new Error('formato de la copia')
    for (const secret of [seedAna, net.key, 'Ana']) if (bytes.toString('latin1').includes(secret) || bytes.toString('hex').includes(secret)) throw new Error('la copia deja algo en claro: ' + secret.slice(0, 6))
    ok('Ajustes → Mi cuenta guarda una copia protegida con una frase propuesta; el archivo no deja nada legible')
    await ana.app.close(); apps.length = 0

    // Otro equipo: perfil nuevo, sin sala, con otra clave de disco para el cifrado en reposo
    const beto = await launch(net, 'Beto', { noKey: true, ready: '.setup', env: { HUMBLECHAT_BACKUP_FILE: file, HUMBLECHAT_VAULT_KEY: crypto.randomBytes(32).toString('hex') } }); apps.push(beto)
    await beto.page.click('#restore')
    await beto.page.fill('#phrase', 'FRASE-EQUIVOCADA-12345')
    await beto.page.click('#restoreGo')
    await waitFor(async () => /no abre esta copia/.test(await beto.page.textContent('#rerror')), 10000, 'frase equivocada')
    ok('con una frase equivocada: «La frase no abre esta copia» y no se toca nada')
    await beto.page.fill('#phrase', phrase.toLowerCase().replace(/-/g, ' ')) // perdona minúsculas y espacios
    await beto.page.click('#restoreGo')
    await beto.page.waitForSelector('.sb-header', { timeout: 30000 })
    ok('con la frase buena (en minúsculas y con espacios) la bienvenida se convierte en la sala de siempre')
    const restored = JSON.parse(await beto.page.evaluate(() => window.humble.init().then((i) => JSON.stringify({ id: i.me.id, name: i.me.name }))))
    const idAna = require('../src/core/identity').loadIdentity(path.join(ana.profile, 'data'), vault).id
    if (restored.id !== idAna) throw new Error(`la identidad restaurada es otra: ${restored.id.slice(0, 8)} ≠ ${idAna.slice(0, 8)}`)
    if (restored.name !== 'Ana') throw new Error('el nombre no se restauró: ' + restored.name)
    ok('la identidad restaurada es la misma (mismo ID y nombre): los demás te ven como la misma persona')
    const sealed = fs.readFileSync(path.join(beto.profile, 'data', 'identity.json'))
    if (sealed.includes(Buffer.from('seed'))) throw new Error('la identidad restaurada debe quedar cifrada con la clave de este equipo')
    ok('en el equipo nuevo la identidad queda cifrada con SU clave de disco, no con la de la copia')
    const marks = await beto.page.evaluate(() => JSON.parse(localStorage.getItem('hc.verified') || '{}'))
    if (marks[amigo] !== 1700000000000) throw new Error('la marca «verificado» no viajó en la copia: ' + JSON.stringify(marks))
    ok('las marcas «verificado» también vuelven con la copia')
  } catch (e) {
    await capturarFallo('e2e2-copia')
    throw e
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Exportar el historial: carpeta con index.html (todo escapado), historial.json y los adjuntos guardados. */
async function exportar() {
  const net = await startNet()
  const apps = []
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-exp-'))
  try {
    console.log('Exportar el historial')
    const ana = await launch(net, 'Ana', { env: { HUMBLECHAT_EXPORT_DIR: out } }); apps.push(ana)
    const evil = '<script>window.__pwn=1</script> & <b>negrita</b>'
    await say(ana, evil)
    await say(ana, 'segundo mensaje')
    const doc = tmpFile('informe final.txt', Buffer.from('contenido del informe'))
    await ana.page.setInputFiles('input[type=file]', doc)
    await waitFor(async () => (await count(ana, '.pend')) === 1, 5000, 'archivo pendiente')
    await ana.page.keyboard.press('Enter')
    await waitFor(async () => (await count(ana, '.msg')) === 3, 10000, 'tres mensajes')
    await ana.page.locator('.up-btns .icon-btn').last().click()
    await ana.page.locator('.st-item', { hasText: 'Almacenamiento' }).click()
    await ana.page.locator('.st-content .btn', { hasText: 'Exportar esta sala' }).click()
    await waitFor(async () => /Listo: 3 mensajes/.test(await ana.page.textContent('.st-content')), 15000, 'exportación terminada')
    const dirs = fs.readdirSync(out)
    if (dirs.length !== 1 || !/^Pchat-.+-\d{4}-\d\d-\d\d/.test(dirs[0])) throw new Error('carpeta de la exportación: ' + dirs.join(','))
    const dir = path.join(out, dirs[0])
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'historial.json'), 'utf8'))
    if (/<script>/i.test(html.replace(/<style>[\s\S]*?<\/style>/, ''))) throw new Error('el HTML exportado contiene una etiqueta script')
    if (!html.includes('&lt;script&gt;window.__pwn=1&lt;/script&gt;') || !html.includes('segundo mensaje')) throw new Error('el texto debería estar, escapado')
    const msgs = json.secciones.find((x) => x.tipo === 'canal').mensajes
    if (msgs.length !== 3 || msgs[0].texto !== evil) throw new Error('historial.json no coincide')
    const adj = msgs[2].adjuntos?.[0]
    if (!adj?.archivo || fs.readFileSync(path.join(dir, adj.archivo), 'utf8') !== 'contenido del informe') throw new Error('el adjunto no se copió descifrado: ' + JSON.stringify(adj))
    ok('se exporta la sala a index.html + historial.json con el texto escapado y el adjunto copiado ya descifrado')
    // en pantalla: el HTML exportado se abre sin ejecutar nada
    const shown = JSON.parse(await ana.app.evaluate(async ({ BrowserWindow }, url) => { // se abre en una ventana aparte, como lo haría un navegador
      const w = new BrowserWindow({ show: false })
      await w.loadURL(url)
      const r = await w.webContents.executeJavaScript('JSON.stringify({ pwn: window.__pwn === 1, text: document.body.innerText.includes("<script>window.__pwn=1</script>") })')
      w.destroy()
      return r
    }, 'file://' + path.join(dir, 'index.html').replace(/\\/g, '/')))
    if (shown.pwn) throw new Error('el HTML exportado ejecutó el script del mensaje')
    if (!shown.text) throw new Error('el mensaje debería verse como texto')
    ok('abierto en un navegador, el mensaje con <script> es solo texto')
  } catch (e) {
    await capturarFallo('e2e2-exportar')
    throw e
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Calidad adaptativa: la voz y la pantalla se ajustan por enlace según cómo vaya la conexión, y los tres modos de pantalla. */
async function calidad() {
  const net = await startNet()
  const apps = []
  try {
    console.log('Calidad adaptativa de voz y pantalla')
    const ana = await launch(net, 'Ana'); apps.push(ana)
    const beto = await launch(net, 'Beto'); apps.push(beto)
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2, 30000, 'Ana y Beto se ven')
    // Más rápido: ajustes cada 0,4 s y esperas cortas entre peldaños (solo para probar)
    for (const p of [ana, beto]) await p.page.evaluate(() => localStorage.setItem('hc.dbg', JSON.stringify({ adaptMs: 400, adaptFast: true })))
    await everyone([ana, beto], (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click())
    const diag = async (p) => {
      await p.page.locator('.up-btns .icon-btn').last().click()
      await p.page.locator('.st-item', { hasText: 'Diagnóstico' }).click()
      await sleep(2500)
      const t = await p.page.locator('pre.diag').textContent()
      await p.page.keyboard.press('Escape')
      await p.page.waitForSelector('.layer.settings', { state: 'detached', timeout: 10000 }) // que se cierre antes de seguir
      return t
    }
    const voz = async (p) => { const m = /calidad \S+ \(hasta (\d+) kbps/.exec(await diag(p)); return m ? Number(m[1]) : 0 }
    await waitFor(async () => (await voz(ana)) >= 64, 40000, 'la voz de Ana arranca (64 kbps o más)')
    ok('la voz arranca en 64 kbps y, con un enlace excelente, sube sola (hasta 128 kbps)')
    await waitFor(async () => (await voz(ana)) >= 96, 40000, 'sube con el enlace excelente')

    // Una mala conexión (simulada) baja la calidad de ESE enlace para que no se corte; al mejorar, vuelve a subir
    const fake = (p, v) => p.page.evaluate((x) => localStorage.setItem('hc.dbg', JSON.stringify({ adaptMs: 400, adaptFast: true, ...(x ? { fakeSample: x } : {}) })), v)
    await fake(ana, { loss: 0.12, rtt: 380, jitter: 55 })
    await waitFor(async () => (await voz(ana)) <= 32, 60000, 'la voz baja con la mala conexión')
    ok('con pérdidas, retardo y variación altos la voz baja de calidad (≤ 32 kbps) en vez de cortarse')
    await fake(ana, null)
    await waitFor(async () => (await voz(ana)) >= 64, 90000, 'la voz vuelve a subir')
    ok('al mejorar la conexión, la voz vuelve a subir sola')

    // Pantalla: tres modos
    const abrirDialogo = async () => { // un solo clic: listar las pantallas puede tardar varios segundos con la máquina cargada
      await abrirCompartir(ana)
    }
    const modos = await (async () => { await abrirDialogo(); return ana.page.locator('.seg-item b').allTextContents() })()
    if (modos.join('|') !== 'Fluida|Óptima|Cine') throw new Error('los modos deberían ser Fluida, Óptima y Cine: ' + modos)
    ok('el diálogo ofrece tres modos: Fluida, Óptima y Cine')
    const compartir = async (modo) => {
      await abrirDialogo()
      await ana.page.locator('.seg-item', { hasText: modo }).click()
      await ana.page.locator('.src-card').first().click()
      await waitFor(async () => (await count(beto, '.tile-watch')) > 0, 20000, 'Beto ve el botón de ver')
      await beto.page.locator('.tile-watch').click()
      await waitFor(() => beto.page.evaluate(() => { const v = document.querySelector('.theater video'); return !!v && v.videoWidth > 0 }), 30000, 'Beto recibe la pantalla')
    }
    const peldano = async () => { const m = /pantalla: modo (\S+) · peldaño (\d+)p(\d+)/.exec(await diag(ana)); return m ? { modo: m[1], h: Number(m[2]), fps: Number(m[3]) } : null }
    await compartir('Cine')
    let p = null
    await waitFor(async () => (p = await peldano()), 20000, 'el diagnóstico enseña el peldaño')
    if (p.modo !== 'Cine' || p.fps < 24) throw new Error('en Cine nunca por debajo de 24 imágenes por segundo: ' + JSON.stringify(p))
    const t = await diag(beto)
    if (!/amortiguador de recepción: voz \d+ ms · pantalla 400 ms/.test(t)) throw new Error('quien ve en modo Cine debería usar un amortiguador de 400 ms:\n' + t.split('\n').filter((l) => /amortiguador|pantalla/.test(l)).join('\n'))
    ok('modo Cine: peldaño ≥ 24 fps y quien lo ve usa un amortiguador grande (400 ms) para que no haya tirones')

    // La CPU justa (simulada) baja la resolución del enlace; al pasar, se queda o vuelve a subir
    const h0 = p.h
    await fake(ana, { loss: 0, rtt: 20, jitter: 2, limit: 'cpu', fps: 4 })
    await waitFor(async () => { const q = await peldano(); return q && q.h < h0 }, 60000, 'la pantalla baja de peldaño por la CPU')
    const baja = await peldano()
    if (baja.fps < 24) throw new Error('en Cine baja la resolución, no las imágenes por segundo: ' + JSON.stringify(baja))
    ok(`si la CPU no da abasto, la pantalla baja de ${h0}p a ${baja.h}p sin tirones (sigue a ${baja.fps} fps)`)
    await fake(ana, null)
    await ana.page.locator('.round.on').click() // dejar de compartir
    await waitFor(async () => (await count(beto, '.theater')) === 0, 15000, 'Beto deja de ver')

    await compartir('Fluida')
    await waitFor(async () => (p = await peldano()), 20000, 'peldaño de la Fluida')
    if (p.modo !== 'Fluida' || p.h > 1080) throw new Error('modo Fluida: ' + JSON.stringify(p))
    ok(`modo Fluida: ${p.h}p a ${p.fps} fps`)
    await ana.page.locator('.round.on').click()
    await waitFor(async () => (await count(beto, '.theater')) === 0, 15000, 'Beto deja de ver')
    await compartir('Óptima')
    await waitFor(async () => (p = await peldano()), 20000, 'peldaño de la Óptima')
    if (p.modo !== 'Óptima') throw new Error('modo Óptima: ' + JSON.stringify(p))
    ok(`modo Óptima: arranca en ${p.h}p a ${p.fps} fps y se ajusta sola`)

    // Calidad automática según los recursos del equipo: si va justo, baja sola; al apagarla en Ajustes, vuelve a todo
    const perfDbg = (load) => ana.page.evaluate((f) => localStorage.setItem('hc.dbg', JSON.stringify({ adaptMs: 400, adaptFast: true, perf: { tickMs: 300, downAfterMs: 600, downEveryMs: 600, upAfterMs: 1500, upEveryMs: 1500, ...(f ? { fake: f } : {}) } })), load)
    const nivel = async () => { const m = /Rendimiento\s+calidad (\S+) \(nivel (\d) de 3\)/.exec(await diag(ana)); return m ? Number(m[2]) : (/Rendimiento\s+calidad automática desactivada/.test(await diag(ana)) ? 'off' : -1) }
    const lite = () => ana.page.evaluate(() => document.documentElement.classList.contains('perf-lite'))
    const menor = (a, b) => a.h < b.h || (a.h === b.h && a.fps < b.fps)
    await perfDbg({ cpu: 0.3, memFree: 0.5, lagMs: 0 })
    await sleep(1500)
    p = await peldano()
    if ((await nivel()) !== 3 || await lite()) throw new Error('con el equipo holgado la calidad debe ser completa')
    ok('con el equipo holgado, la calidad automática se queda en el nivel 3 (completa) y la interfaz conserva sus animaciones')
    const antes = p
    await perfDbg({ cpu: 0.97, memFree: 0.5, lagMs: 0 })
    await waitFor(async () => { const n = await nivel(); return n !== 'off' && n <= 1 }, 60000, 'baja de nivel con el procesador ahogado')
    let bajo = null
    await waitFor(async () => { const q = await peldano(); if (q && menor(q, antes)) { bajo = q; return true } return false }, 30000, 'la pantalla sale por un peldaño inferior')
    if (!(await lite())) throw new Error('con el equipo justo se quitan las animaciones de la interfaz (clase perf-lite)')
    ok(`con el procesador al 97 %, la calidad baja sola (la pantalla pasa de ${antes.h}p${antes.fps} a un peldaño inferior) y se quitan los adornos de la interfaz`)
    // Apagarla en Ajustes devuelve todo a su sitio sin que nadie tenga que esperar
    await ana.page.locator('.up-btns .icon-btn').last().click()
    await ana.page.locator('.st-item', { hasText: 'Aplicación' }).click()
    await ana.page.locator('.sw-row', { hasText: 'Ajustar la calidad según' }).locator('.switch').click()
    await ana.page.keyboard.press('Escape')
    await ana.page.waitForSelector('.layer.settings', { state: 'detached', timeout: 10000 })
    await waitFor(async () => (await nivel()) === 'off', 15000, 'el diagnóstico dice que está desactivada')
    await waitFor(async () => !(await lite()), 15000, 'vuelven las animaciones')
    let despues = null
    await waitFor(async () => { despues = await peldano(); return despues && menor(bajo, despues) }, 30000, `la pantalla sube de peldaño (antes ${antes.h}p${antes.fps}, rebajada ${bajo.h}p${bajo.fps}, ahora ${despues && despues.h}p${despues && despues.fps})`)
    ok('desactivada en Ajustes, todo vuelve al nivel completo al instante aunque el equipo siga ahogado')
    await ana.page.locator('.up-btns .icon-btn').last().click()
    await ana.page.locator('.st-item', { hasText: 'Aplicación' }).click()
    await ana.page.locator('.sw-row', { hasText: 'Ajustar la calidad según' }).locator('.switch').click()
    await ana.page.keyboard.press('Escape')
    await ana.page.waitForSelector('.layer.settings', { state: 'detached', timeout: 10000 })
    await perfDbg({ cpu: 0.2, memFree: 0.5, lagMs: 0 })
    await waitFor(async () => (await nivel()) === 3, 60000, 'al volver a ir holgado, la calidad vuelve a subir')
    ok('al volver a ir holgado el equipo, la calidad sube de nuevo hasta el nivel 3')
  } catch (e) {
    await capturarFallo('e2e2-calidad')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Envío directo de archivos grandes: se ofrece, quien acepta lo recibe en Descargas y en el historial solo queda un aviso. */
async function envio() {
  const net = await startNet()
  const apps = []
  try {
    console.log('Envío directo de archivos grandes')
    const texts = (p) => p.page.locator('.msg').allTextContents()
    const bajadas = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bajadas-'))
    const ana = await launch(net, 'Ana'); apps.push(ana)
    const beto = await launch(net, 'Beto', { env: { HUMBLECHAT_DOWNLOADS: bajadas } }); apps.push(beto)
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2, 30000, 'se ven')
    const grande = crypto.randomBytes(26 * 1024 * 1024) // más que un adjunto normal (25 MB)
    const hash = crypto.createHash('sha256').update(grande).digest('hex')
    const f = tmpFile('pelicula de prueba.mkv', grande)
    await ana.page.setInputFiles('input[type=file]', f)
    await ana.page.locator('.modal h2', { hasText: 'envío directo' }).waitFor({ timeout: 10000 })
    if ((await count(ana, '.pend')) !== 0) throw new Error('un archivo grande no debe quedar como adjunto normal')
    await ana.page.locator('.modal .btn.brand', { hasText: 'Ofrecer el archivo' }).click()
    await beto.page.waitForSelector('.xfer:has-text("quiere enviarte")', { timeout: 20000 })
    if (fs.readdirSync(bajadas).length !== 0) throw new Error('no debe guardarse nada hasta aceptar')
    await beto.page.locator('.xfer .btn', { hasText: 'Aceptar' }).click()
    await waitFor(() => fs.existsSync(path.join(bajadas, 'pelicula de prueba.mkv')) && fs.readdirSync(bajadas).length === 1, 60000, 'el archivo llega a Descargas')
    if (crypto.createHash('sha256').update(fs.readFileSync(path.join(bajadas, 'pelicula de prueba.mkv'))).digest('hex') !== hash) throw new Error('el archivo recibido es distinto')
    await beto.page.waitForSelector('.xfer:has-text("Recibido de")', { timeout: 15000 })
    await ana.page.waitForSelector('.xfer:has-text("entregado")', { timeout: 15000 })
    ok('un archivo de 26 MB se ofrece, se acepta y llega directo, idéntico, a la carpeta de descargas')
    await waitFor(async () => (await texts(beto)).some((t) => t.includes('por envío directo')), 15000, 'el aviso llega a la sala')
    const aviso = (await texts(ana)).find((t) => t.includes('por envío directo')) || ''
    if (!/pelicula de prueba\.mkv/.test(aviso) || !/26\.\d MB/.test(aviso) || !/Beto/.test(aviso)) throw new Error('el aviso debería decir qué, de qué tamaño y a quién: ' + aviso)
    const adj = await ana.page.evaluate(async () => (await window.humble.history('general', { limit: 20 })).flatMap((m) => m.att || []).length)
    if (adj !== 0) throw new Error('el archivo no debe guardarse como adjunto de la sala')
    ok('en el historial solo queda un aviso corto: quién, qué, de qué tamaño y a quién')

    // en un mensaje directo también (allí cualquier archivo va por envío directo)
    await ana.page.locator('.member', { hasText: 'Beto' }).first().click()
    await ana.page.locator('.profile-card .btn', { hasText: 'Enviar mensaje' }).click()
    await ana.page.waitForSelector('.composer textarea')
    const pequeno = tmpFile('notas.txt', crypto.randomBytes(40000))
    await ana.page.setInputFiles('input[type=file]', pequeno)
    await ana.page.locator('.modal h2', { hasText: 'Enviar un archivo' }).waitFor({ timeout: 10000 })
    await ana.page.locator('.modal .btn.brand', { hasText: 'Ofrecer el archivo' }).click()
    await beto.page.locator('.xfer:has-text("quiere enviarte") .btn', { hasText: 'Aceptar' }).click({ timeout: 20000 })
    await waitFor(() => fs.existsSync(path.join(bajadas, 'notas.txt')), 30000, 'llega el del directo')
    ok('en un mensaje directo también se ofrece y se recibe en Descargas')
  } catch (e) {
    for (const p of apps) { try { console.error(`Avisos y capas en ${p.name}:`, JSON.stringify(await p.page.$$eval('.toast, .layer, .xfer', (els) => els.map((x) => x.className + ' → ' + x.textContent.slice(0, 160))))) } catch {} }
    await capturarFallo('e2e2-envio')
    throw e
  } finally {
    for (const p of apps.splice(0)) await p.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Voz y cámara sin ningún candidato real de WebRTC: solo el túnel por la red P2P (también se ejecuta en Windows). */
async function tunel() {
  const apps = []
  const close = async () => { for (const p of apps.splice(0)) await p.app.close().catch(() => {}) }
  let n5
  try {
    const env = { HUMBLECHAT_FAKE_AUDIO_FILE: path.join(__dirname, 'speech.wav') }
    const idOf = (p) => p.page.evaluate(() => window.humble.init().then((i) => i.me.id))
    console.log('Voz y vídeo sin conexión WebRTC directa (túnel por la red P2P)')
    n5 = await startNet()
    const [q1, q2] = [await launch(n5, 'Ana', { env }), await launch(n5, 'Beto', { env })]
    apps.push(q1, q2)
    for (const p of [q1, q2]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 2, 25000, 'se ven')
    const [j1, j2] = [await idOf(q1), await idOf(q2)]
    // Sin candidatos reales: la única forma de que WebRTC conecte es el túnel (como con un CGNAT de datos móviles)
    await q1.page.evaluate((v) => localStorage.setItem('hc.dbg', JSON.stringify({ tunnelOnly: [v], verbose: true })), j2)
    await q2.page.evaluate((v) => localStorage.setItem('hc.dbg', JSON.stringify({ tunnelOnly: [v], verbose: true })), j1)
    await joinVoice([q1, q2])
    await waitFor(() => hears(q2, 'Ana'), 30000, 'Beto oye a Ana por el túnel')
    await waitFor(() => hears(q1, 'Beto'), 30000, 'Ana oye a Beto por el túnel')
    const paths = await q1.page.evaluate(async () => (await (await import('/voice.js')).diagnostics()).map((d) => d.path))
    if (!paths.length || !paths.every((x) => x === 'por túnel de la red P2P')) throw new Error('el camino debería ser el túnel, no: ' + paths.join(', '))
    const dg = await q1.page.evaluate(async () => (await (await import('/voice.js')).diagnostics())[0])
    if (!dg.tunnel || !(dg.tunnel.tx > 0 && dg.tunnel.rx > 0)) throw new Error('el diagnóstico debería contar paquetes del túnel: ' + JSON.stringify(dg.tunnel))
    if (!dg.ice || dg.ice.state !== 'connected' && dg.ice.state !== 'completed') throw new Error('estado ICE inesperado: ' + JSON.stringify(dg.ice))
    ok('sin conexión directa de WebRTC, la voz viaja por el túnel de la red P2P (y el diagnóstico lo cuenta)')
    await q1.page.locator('.round[aria-label="Encender cámara"]').click()
    await waitFor(() => q2.page.evaluate(() => [...document.querySelectorAll('.tile.has-cam video.cam')].some((v) => v.videoWidth > 0)), 30000, 'Beto ve la cámara de Ana por el túnel')
    ok('la cámara también llega por el túnel')
    // Pantalla compartida (Xvfb tarda a veces en dar la lista de pantallas: se reintenta el gesto)
    for (let i = 0; i < 4; i++) {
      await q1.page.locator('.round[aria-label="Compartir pantalla"]').click()
      if (await q1.page.locator('.src-card').first().waitFor({ timeout: 25000 }).then(() => true, () => false)) break
      await q1.page.keyboard.press('Escape')
    }
    await q1.page.locator('.src-card').first().click()
    await waitFor(async () => (await count(q2, '.tile-watch')) > 0, 20000, 'Beto ve el botón de ver pantalla')
    await q2.page.locator('.tile-watch').click()
    await waitFor(() => q2.page.evaluate(() => { const v = document.querySelector('.theater video'); return !!v && v.videoWidth > 0 }), 40000, 'Beto recibe el vídeo de la pantalla por el túnel')
    ok('la pantalla compartida también llega por el túnel')
  } catch (e) {
    await capturarFallo('e2e2-tunel')
    throw e
  } finally {
    await close()
    await n5?.testnet.destroy().catch(() => {})
  }
}


/**
 * Control remoto de pantalla con Electron REAL: Beto comparte la pantalla entera y Ana le pide manejarla. El diálogo de permiso es el
 * NATIVO del sistema (aquí se sustituye `dialog.showMessageBox` desde el proceso principal, sin ninguna puerta trasera en la
 * aplicación: la interfaz no puede contestarlo). Primero con el inyector «grabador» (apunta lo que se le pide) y al final, en Linux,
 * con el inyector REAL de X11 y comprobando dónde queda el puntero de verdad.
 */
async function control() {
  const SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'
  const net = await startNet()
  const apps = []
  const nativeDialog = (p) => p.app.evaluate(({ dialog }) => {
    globalThis.__dlg = []
    dialog.showMessageBox = (...args) => {
      const opts = args[args.length - 1]
      return new Promise((resolve) => { globalThis.__dlg.push({ opts: { ...opts, signal: undefined }, resolve }); opts.signal?.addEventListener('abort', () => resolve({ response: 1 })) })
    }
  })
  const dialogs = (p) => p.app.evaluate(() => globalThis.__dlg.map((d) => d.opts))
  const answer = (p, i, response, checked) => p.app.evaluate((_e, a) => globalThis.__dlg[a.i].resolve({ response: a.response, ...(a.checked === undefined ? {} : { checkboxChecked: a.checked }) }), { i, response, checked })
  const recorded = (p) => p.app.evaluate(() => globalThis.__hcRc || [])
  const banners = (p) => p.app.windows().filter((w) => /rcbanner\.html/.test(w.url()))
  const shortcutOn = (p) => p.app.evaluate(({ globalShortcut }, k) => globalShortcut.isRegistered(k), SHORTCUT)
  const toasts = (p) => p.page.locator('.toast').allTextContents()
  const diaCompartir = async (p) => {
    await abrirCompartir(p)
  }
  try {
    console.log('Control remoto de pantalla (permiso, aviso, atajo de emergencia y entrada)')
    for (const [name, env] of [['Ana', {}], ['Beto', { HUMBLECHAT_RC_TEST: 'record' }]]) apps.push(await launch(net, name, { env }))
    const [ana, beto] = apps
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2, 30000, 'Ana y Beto se ven')
    await nativeDialog(beto)
    await everyone([ana, beto], (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click())

    // ── Sin compartir pantalla no hay forma de pedir control ──
    await waitFor(async () => (await count(ana, '.tile-watch')) === 0, 5000, 'nada que ver todavía')
    if (await count(ana, '.rc-ask')) throw new Error('sin pantalla compartida no debe haber botón de control')

    // ── Beto comparte la pantalla ENTERA ──
    await diaCompartir(beto)
    await beto.page.locator('.seg-item', { hasText: 'Fluida' }).click()
    await beto.page.locator('.src-card').first().click()
    await waitFor(async () => (await count(ana, '.tile-watch')) > 0, 30000, 'Ana ve el botón de ver')
    await ana.page.locator('.tile-watch').click()
    await waitFor(() => ana.page.evaluate(() => { const v = document.querySelector('.theater video'); return !!v && v.videoWidth > 0 }), 30000, 'Ana recibe la pantalla')
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 15000, 'aparece «Pedir control»')
    ok('con una pantalla entera compartida, quien la ve tiene el botón «Pedir control»')

    // ── Rechazar: sin aviso, sin atajo, sin entrada ──
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await dialogs(beto)).length === 1, 15000, 'confirmación en Beto')
    let d = (await dialogs(beto))[0]
    if (d.type !== 'warning' || d.defaultId !== 1 || d.cancelId !== 1 || d.buttons[0] !== 'Permitir esta vez') throw new Error('el diálogo debe rechazar por defecto: ' + JSON.stringify(d))
    if (!/Ana/.test(d.message) || !/TODA tu pantalla/.test(d.detail) || !/30 minutos/.test(d.detail)) throw new Error('el diálogo debe decir quién pide y qué implica:\n' + d.message + '\n' + d.detail)
    if (banners(beto).length || await shortcutOn(beto)) throw new Error('mientras se pregunta no hay aviso ni atajo')
    ok('Beto ve un diálogo NATIVO que dice quién pide y qué implica, con «Rechazar» como opción por defecto')
    await answer(beto, 0, 1)
    await waitFor(async () => (await toasts(ana)).some((t) => /rechazado el control/.test(t)), 10000, 'Ana se entera del rechazo')
    const inicio = await recorded(beto)
    if (inicio.length) throw new Error('rechazado: no debe haber inyector: ' + JSON.stringify(inicio))
    ok('al rechazar no se abre el inyector, no hay aviso, ni atajo, y Ana lo sabe')

    // ── Aceptar ──
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 10000, 'el botón vuelve')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await dialogs(beto)).length === 2, 15000, 'segundo diálogo')
    if ((await dialogs(beto))[1].checkboxLabel) throw new Error('sin activar el ajuste, el diálogo no debe ofrecer el portapapeles')
    await answer(beto, 1, 0)
    await waitFor(async () => (await count(ana, '.rc-release')) === 1, 15000, 'Ana controla')
    if (await count(ana, '.rc-clip')) throw new Error('sin portapapeles concedido no debe haber botones de portapapeles')
    await waitFor(async () => banners(beto).length === 1, 10000, 'aviso en Beto')
    if (!(await shortcutOn(beto))) throw new Error('el atajo de emergencia debe estar activo durante el control')
    await waitFor(async () => (await count(beto, '.rc-host')) === 1, 10000, 'franja en la interfaz de Beto')
    const banner = banners(beto)[0]
    await waitFor(async () => /Ana está controlando tu pantalla/.test(await banner.locator('#txt').textContent()), 10000, 'texto del aviso')
    if (await banner.evaluate(() => typeof window.humble)  !== 'undefined') throw new Error('el aviso no debe tener acceso al puente de la aplicación')
    ok('al aceptar: aviso rojo permanente, atajo de emergencia y franja en la interfaz; Ana ve «Soltar control»')

    // ── La entrada llega, con las coordenadas bien traducidas ──
    const box = await ana.page.evaluate(() => { const v = document.querySelector('.theater video'); const r = v.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, vw: v.videoWidth, vh: v.videoHeight } })
    const k = Math.min(box.w / box.vw, box.h / box.vh); const cw = box.vw * k; const ch = box.vh * k
    const px = box.x + (box.w - cw) / 2 + cw * 0.25; const py = box.y + (box.h - ch) / 2 + ch * 0.75
    await ana.page.mouse.move(px, py)
    await ana.page.mouse.down(); await ana.page.mouse.up()
    await ana.page.keyboard.press('KeyH')
    await ana.page.mouse.wheel(0, 200)
    await waitFor(async () => { const r = await recorded(beto); return r.some((e) => e[0] === 'key' && e[1] === 35 && e[2] === false) && r.some((e) => e[0] === 'wheel') }, 10000, 'tecla H y rueda aplicadas')
    const rec = await recorded(beto)
    const moves = rec.filter((e) => e[0] === 'move')
    const dw = await beto.app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds)
    const want = [Math.round(dw.width * 0.25), Math.round(dw.height * 0.75)]
    if (!moves.length || Math.abs(moves.at(-1)[1] - want[0]) > 3 || Math.abs(moves.at(-1)[2] - want[1]) > 3) throw new Error(`el puntero debería estar en ${want} y se pidió ${JSON.stringify(moves.at(-1))}`)
    if (!rec.some((e) => e[0] === 'btn' && e[1] === 0 && e[2] === true) || !rec.some((e) => e[0] === 'btn' && e[1] === 0 && e[2] === false)) throw new Error('falta el clic')
    if (!rec.some((e) => e[0] === 'wheel' && e[2] === 2)) throw new Error('falta la rueda: ' + JSON.stringify(rec.filter((e) => e[0] === 'wheel')))
    if (!rec.some((e) => e[0] === 'key' && e[1] === 35 && e[2] === true)) throw new Error('falta la pulsación de H')
    ok('el ratón, el clic, la rueda y el teclado de Ana llegan al equipo de Beto con las coordenadas correctas')

    // El teclado de Ana es del otro equipo mientras controla: escribir no toca su propio chat
    await ana.page.keyboard.press('KeyZ')
    if ((await ana.page.locator('.composer textarea').inputValue().catch(() => '')).includes('z')) throw new Error('el teclado debe ir al otro equipo, no a la interfaz local')

    // ── Atajo de salida del controlador: suelta todo ──
    await ana.page.keyboard.down('ShiftLeft')
    await waitFor(async () => (await recorded(beto)).some((e) => e[0] === 'key' && e[1] === 42 && e[2] === true), 10000, 'Mayús pulsada en el otro equipo')
    await ana.page.keyboard.press('Control+Alt+Shift+Escape')
    await waitFor(async () => (await count(ana, '.rc-release')) === 0 && (await count(beto, '.rc-host')) === 0 && banners(beto).length === 0, 15000, 'todo se recoge')
    const fin = await recorded(beto)
    if (!fin.some((e) => e[0] === 'key' && e[1] === 42 && e[2] === false)) throw new Error('al soltar el control, la tecla pulsada debe soltarse: ' + JSON.stringify(fin.slice(-6)))
    if (fin.at(-1)[0] !== 'close') throw new Error('el inyector debe cerrarse')
    if (await shortcutOn(beto)) throw new Error('el atajo debe liberarse')
    ok('Ctrl+Alt+Mayús+Esc del controlador lo suelta todo: teclas pulsadas liberadas, aviso fuera, atajo liberado, inyector cerrado')
    await ana.page.keyboard.up('ShiftLeft').catch(() => {})

    // ── El permiso era de UNA vez: pedir de nuevo vuelve a preguntar ──
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 10000, 'el botón vuelve')
    await beto.page.evaluate(() => window.humble.setSettings({ rcClipboard: true })) // Ajustes → Aplicación → control remoto: copiar y pegar texto
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await dialogs(beto)).length === 3, 15000, 'tercer diálogo')
    await answer(beto, 2, 0, true)
    await waitFor(async () => banners(beto).length === 1, 15000, 'segunda sesión')
    ok('el permiso no se recuerda: cada sesión pregunta de nuevo')

    // ── Portapapeles de texto: opcional (desactivado por defecto), con casilla en el diálogo de cada sesión ──
    const dc = (await dialogs(beto))[2]
    if (!/copiar y pegar texto/.test(dc.checkboxLabel || '') || dc.checkboxChecked !== true || dc.defaultId !== 1) throw new Error('con el ajuste activo el diálogo ofrece la casilla (marcada) y sigue rechazando por defecto: ' + JSON.stringify(dc))
    await waitFor(async () => (await count(ana, '.rc-clip')) === 2, 15000, 'Ana ve los botones de portapapeles')
    // OJO: bajo Xvfb las dos aplicaciones comparten UN portapapeles de verdad (el de X11), así que se comprueba por lo que RECIBE cada una
    // tras vaciarlo desde fuera de la sesión, y no por «el portapapeles ya tiene el texto» (eso lo cumpliría aunque no llegase nada).
    const leer = (p) => p.app.evaluate(({ clipboard }) => clipboard.readText())
    const escribir = (p, t) => p.app.evaluate(({ clipboard }, x) => clipboard.writeText(x), t)
    await escribir(ana, 'de Ana para Beto')
    await ana.page.locator('.rc-clip', { hasText: 'Enviar mi portapapeles' }).click()
    await waitFor(async () => (await toasts(ana)).some((t) => /Texto enviado/.test(t)), 10000, 'Ana ve que se envió')
    await waitFor(async () => (await toasts(beto)).some((t) => /ha pegado texto en tu portapapeles \(16 caracteres\)/.test(t)), 10000, 'Beto es avisado de que le han pegado 16 caracteres')
    await escribir(beto, 'de Beto para Ana')
    await sleep(1800)
    await ana.page.locator('.rc-clip', { hasText: 'Traer el suyo' }).click()
    await waitFor(async () => (await toasts(ana)).some((t) => /Portapapeles de .* copiado \(16 caracteres\)/.test(t)), 10000, 'Ana recibe el texto de Beto')
    await waitFor(async () => (await toasts(beto)).some((t) => /ha copiado el texto de tu portapapeles/.test(t)), 10000, 'Beto es avisado de que lo han leído')
    if ((await leer(ana)) !== 'de Beto para Ana') throw new Error('el texto traído debe quedar en el portapapeles de Ana: ' + await leer(ana))
    ok('portapapeles: con el ajuste activo y la casilla marcada, Ana envía y trae texto; Beto es avisado de cada uso')

    // ── Parada de emergencia del anfitrión: botón «Detener» del aviso ──
    await banners(beto)[0].locator('#stop').click()
    await waitFor(async () => (await count(ana, '.rc-release')) === 0 && banners(beto).length === 0, 15000, 'Beto corta con el aviso')
    await waitFor(async () => (await toasts(ana)).some((t) => /cortado el control/.test(t)), 10000, 'Ana se entera')
    ok('el botón «Detener» del aviso corta el control al instante y se lo dice al controlador')

    // ── Dejar de compartir también corta ──
    // (el anfitrión atiende como mucho 3 peticiones por persona y minuto: se espera a que pase la ventana)
    await sleep(62000)
    await beto.page.evaluate(() => window.humble.setSettings({ rcClipboard: false })) // y de paso: apagado el ajuste, el diálogo ya no lo ofrece
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 10000, 'el botón vuelve')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await dialogs(beto)).length === 4, 15000, 'cuarto diálogo')
    if ((await dialogs(beto))[3].checkboxLabel) throw new Error('al desactivar el ajuste, el diálogo ya no ofrece el portapapeles')
    await answer(beto, 3, 0)
    await waitFor(async () => banners(beto).length === 1 && (await shortcutOn(beto)), 15000, 'tercera sesión')
    // Dejar de compartir también corta (el atajo global real se prueba con X11 de verdad en controlReal)
    await beto.page.locator('.round.on').click()
    await waitFor(async () => (await count(ana, '.rc-release')) === 0 && banners(beto).length === 0, 15000, 'dejar de compartir corta el control')
    await waitFor(async () => (await toasts(ana)).some((t) => /dejado de compartir/.test(t)), 10000, 'Ana se entera')
    if (await shortcutOn(beto)) throw new Error('el atajo debe liberarse')
    ok('si Beto deja de compartir la pantalla, el control se corta y todo se recoge')

    // ── Una ventana (no pantalla entera) no se puede ceder ──
    // (en Xvfb no hay ventanas listables; la regla está en las pruebas del nodo: rc:share con «window:…» devuelve rc:false)

    // ── Bloquear a una persona ──
    await diaCompartir(beto)
    await beto.page.locator('.seg-item', { hasText: 'Fluida' }).click()
    await beto.page.locator('.src-card').first().click()
    await waitFor(async () => (await count(ana, '.tile-watch')) > 0, 30000, 'Ana vuelve a ver el botón')
    await ana.page.locator('.tile-watch').click()
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 20000, 'botón otra vez')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await dialogs(beto)).length === 5, 15000, 'quinto diálogo')
    await answer(beto, 4, 2) // Rechazar y bloquear
    await waitFor(async () => (await toasts(ana)).some((t) => /no admite peticiones/.test(t)), 10000, 'bloqueado')
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 10000, 'botón otra vez')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await sleep(1500)
    if ((await dialogs(beto)).length !== 5) throw new Error('una persona bloqueada no debe volver a abrir diálogos')
    ok('«Rechazar y bloquear»: esa persona no vuelve a abrir diálogos')

    // ── Los canales: solo la ventana principal puede usarlos; la interfaz no tiene forma de CONCEDER ──
    const api = await beto.page.evaluate(() => Object.keys(window.humble).filter((n) => /^rc/i.test(n)).sort())
    if (api.join(',') !== 'rcClipPull,rcClipPush,rcHostStop,rcInput,rcRequest,rcShare,rcStop') throw new Error('la interfaz no debe tener ningún canal para conceder el control: ' + api)
    ok('la interfaz solo puede pedir, parar, pasar texto (si se concedió en el diálogo) o informar de lo que comparte: no existe ningún canal para conceder')
  } catch (e) {
    await capturarFallo('e2e2-control')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
  if (process.platform === 'linux') await controlReal()
}

/** El inyector REAL de X11 en una pantalla virtual: el puntero del sistema acaba donde lo manda Ana, y se suelta todo al terminar. */
async function controlReal() {
  const net = await startNet()
  const apps = []
  try {
    console.log('Control remoto con el inyector real de X11')
    for (const name of ['Ana', 'Beto']) apps.push(await launch(net, name))
    const [ana, beto] = apps
    await waitFor(async () => (await count(ana, '.member:not(.offline)')) === 2, 30000, 'Ana y Beto se ven')
    await beto.app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) }) // «Permitir esta vez»
    await everyone([ana, beto], (p) => p.page.locator('.vch .ch', { hasText: 'General' }).click())
    await abrirCompartir(beto)
    await beto.page.locator('.seg-item', { hasText: 'Fluida' }).click()
    await beto.page.locator('.src-card').first().click()
    await waitFor(async () => (await count(ana, '.tile-watch')) > 0, 30000, 'Ana ve el botón de ver')
    await ana.page.locator('.tile-watch').click()
    await waitFor(() => ana.page.evaluate(() => { const v = document.querySelector('.theater video'); return !!v && v.videoWidth > 0 }), 30000, 'Ana recibe la pantalla')
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 15000, 'botón de control')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await count(ana, '.rc-release')) === 1, 20000, 'Ana controla con el inyector real')
    const box = await ana.page.evaluate(() => { const v = document.querySelector('.theater video'); const r = v.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, vw: v.videoWidth, vh: v.videoHeight } })
    const k = Math.min(box.w / box.vw, box.h / box.vh); const cw = box.vw * k; const ch = box.vh * k
    const dw = await beto.app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds)
    for (const [fx, fy] of [[0.3, 0.6], [0.8, 0.4]]) {
      await ana.page.mouse.move(box.x + (box.w - cw) / 2 + cw * fx, box.y + (box.h - ch) / 2 + ch * fy)
      const want = [Math.round(fx * (dw.width - 1)), Math.round(fy * (dw.height - 1))]
      await waitFor(async () => { const c = await beto.app.evaluate(({ screen }) => screen.getCursorScreenPoint()); return Math.abs(c.x - want[0]) <= 3 && Math.abs(c.y - want[1]) <= 3 }, 8000, `el puntero real en ${want}`)
    }
    ok('con el inyector real de X11, el puntero del sistema de Beto acaba exactamente donde lo mueve Ana')

    // El atajo de emergencia REAL: alguien pulsa Ctrl+Alt+Mayús+Esc en el teclado de Beto (aquí, otro cliente X11 que lo simula)
    const { X11Injector } = require('../src/main/inject/x11')
    const teclado = new X11Injector()
    await teclado.init()
    const P = require('../src/core/rcproto')
    const chord = ['ControlLeft', 'AltLeft', 'ShiftLeft', 'Escape']
    for (const c of chord) teclado.key(P.KEYS[c], true)
    for (const c of [...chord].reverse()) teclado.key(P.KEYS[c], false)
    await waitFor(async () => (await count(ana, '.rc-release')) === 0 && (await count(beto, '.rc-host')) === 0, 15000, 'el atajo corta el control')
    await waitFor(async () => (await ana.page.locator('.toast').allTextContents()).some((t) => /cortado el control/.test(t)), 10000, 'Ana se entera')
    teclado.close()
    ok('el atajo de emergencia REAL (Ctrl+Alt+Mayús+Esc pulsado en el teclado del anfitrión) corta el control al instante')

    // Y otra vez, ahora soltando desde el lado del controlador
    await waitFor(async () => (await count(ana, '.rc-ask')) === 1, 10000, 'el botón vuelve')
    await ana.page.locator('.theater-video').hover()
    await ana.page.locator('.rc-ask').click()
    await waitFor(async () => (await count(ana, '.rc-release')) === 1, 20000, 'segunda sesión real')
    await ana.page.keyboard.press('Control+Alt+Shift+Escape')
    await waitFor(async () => (await count(ana, '.rc-release')) === 0, 15000, 'suelta')
    ok('y al soltar desde el lado del controlador, el control termina limpiamente')
  } catch (e) {
    await capturarFallo('e2e2-control-real')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}


// ───────────── La ventana de confirmación de Pchat (consentwin.js), la de verdad ─────────────
// Se vigila su aparición en cada instancia, se anota lo que enseña en cuanto se pinta y se contesta pulsando sus botones (como una persona).
// Cada «diálogo» que devuelve `confirmaciones` es una de esas ventanas, en orden de aparición. Nada de sustituir funciones del proceso principal.
function vigilarConfirmaciones(p) {
  p.confirmaciones = []
  if (p._vigilaConfirmaciones) return
  p._vigilaConfirmaciones = true
  p.app.on('window', (page) => {
    const reg = { page, snap: null }
    reg.ready = (async () => {
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 })
        if (!/consent\.html/.test(page.url())) return null
        await page.waitForFunction(() => document.getElementById('q')?.textContent, null, { timeout: 10000 })
        reg.snap = await page.evaluate(() => {
          const t = (id) => document.getElementById(id).textContent
          const check = document.getElementById('check')
          return {
            title: document.title, question: t('q'), chip: t('chip'), lead: t('lead'), warning: t('warning'),
            points: [...document.querySelectorAll('#points li')].map((li) => li.textContent.replace(/^[✓i!]/, '')),
            details: [...document.querySelectorAll('#details li')].map((li) => li.textContent),
            checkbox: check.hidden ? '' : t('checktext'), confirm: t('ok'), cancel: t('cancel'),
            focus: document.activeElement && document.activeElement.id, okDisabled: document.getElementById('ok').disabled, danger: document.getElementById('ok').className.includes('danger')
          }
        })
        return reg
      } catch { return null }
    })()
    p.confirmaciones.push(reg)
  })
}
const confirmacionesAbiertas = async (p) => (await Promise.all(p.confirmaciones.map((r) => r.ready))).filter(Boolean)
const dialogosDe = async (p) => (await confirmacionesAbiertas(p)).map((r) => r.snap)
/** Contesta la i-ésima ventana: `response` 0 = el botón principal, 1 = el de cancelar; `checked` marca o desmarca la casilla antes. */
async function contestarDialogo(p, i, response, checked) {
  const reg = (await confirmacionesAbiertas(p))[i]
  if (!reg) throw new Error('no hay una ventana de confirmación número ' + (i + 1))
  if (response === 1) return reg.page.locator('#cancel').click()
  if (checked !== undefined) await reg.page.locator('#check').setChecked(checked)
  return reg.page.locator('#ok').click({ timeout: 5000 })
}

/** Compartir un puerto («Jugar juntos»): tres instancias reales, la ventana de confirmación de verdad (se contesta pulsando sus botones) y servicios reales. */
async function puertos() {
  const net_ = require('net')
  const net = await startNet()
  const apps = []
  const nativeDialog = async (p) => vigilarConfirmaciones(p)
  const dialogs = dialogosDe
  const answer = contestarDialogo
  const toasts = (p) => p.page.locator('.toast').allTextContents()
  const openModal = async (p) => {
    await p.page.locator('.sb-header').click()
    await p.page.locator('.ctx-item', { hasText: 'Jugar juntos' }).click()
    await p.page.waitForSelector('[data-ports-modal]')
  }
  const closeModal = (p) => p.page.locator('[data-ports-modal] ~ .modal-foot .btn.brand, .modal.ports .modal-foot .btn.brand').first().click()
  // un servicio TCP de eco en el proceso de la prueba (el «servidor de juego» de Ana)
  const conns = []
  const svc = net_.createServer((s) => { conns.push(s); s.pipe(s) })
  await new Promise((r) => svc.listen(0, '127.0.0.1', r))
  const port = svc.address().port
  // y el «servidor de juego» que Pchat reconoce solo (Ana lo tiene en el catálogo con otro nombre: el de Beto y Carla no, que comparten equipo con ella)
  const gameConns = []
  const gsvc = net_.createServer((s) => { gameConns.push(s); s.pipe(s) })
  await new Promise((r) => gsvc.listen(0, '127.0.0.1', r))
  const gport = gsvc.address().port
  const openAdv = async (p) => { if (!(await p.page.locator('details[data-ports-adv]').evaluate((e) => e.open))) await p.page.locator('details[data-ports-adv] > summary').click() }
  const talk = (p, msg) => new Promise((resolve, reject) => {
    const s = net_.connect({ host: '127.0.0.1', port: p })
    const t = setTimeout(() => { s.destroy(); reject(new Error('sin respuesta del túnel')) }, 15000)
    s.on('data', (d) => { clearTimeout(t); s.destroy(); resolve(d.toString()) })
    s.on('error', (e) => { clearTimeout(t); reject(e) })
    s.write(msg)
  })
  try {
    console.log('Jugar juntos: compartir un puerto (confirmación, permisos, túnel de verdad y cortes)')
    const gamesEnv = { HUMBLECHAT_GAMES_EXTRA: JSON.stringify([{ id: 'prueba', name: 'Juego de prueba', port: gport, protos: ['tcp'] }]), HUMBLECHAT_GAMES_POLL_MS: '1000' }
    apps.push(await launch(net, 'Ana', { env: gamesEnv }))
    for (const name of ['Beto', 'Carla']) apps.push(await launch(net, name))
    const [ana, beto, carla] = apps
    for (const p of apps) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 40000, p.name + ' ve a los 3')
    await nativeDialog(ana)

    // ── Automático: Pchat ve el servidor abierto y se comparte con un clic; los demás se unen con otro ──
    await waitFor(async () => (await toasts(ana)).some((t) => /He visto tu servidor de Juego de prueba/.test(t)), 20000, 'aviso de servidor detectado')
    ok('Pchat ve solo el servidor de juego que Ana tiene abierto y le propone compartirlo (un aviso con botón)')
    await ana.page.locator('.toast-action', { hasText: 'Compartir con la sala' }).click()
    await waitFor(async () => (await dialogs(ana)).length === 1, 15000, 'confirmación desde el aviso')
    let dg = (await dialogs(ana))[0]
    if (dg.focus !== 'cancel' || dg.confirm !== 'Compartir' || dg.cancel !== 'Ahora no' || !new RegExp(`Puerto ${gport}`).test(dg.chip) || !/Juego de prueba/.test(dg.question) || !/toda la sala/.test(dg.question) || !dg.details.some((x) => /TODA la sala/.test(x)) || dg.checkbox || dg.warning) throw new Error('la confirmación del atajo: ' + JSON.stringify(dg))
    if (dg.points.length > 3 || dg.question.length > 80 || dg.lead.length > 200) throw new Error('la confirmación debe ser breve (3 frases, pregunta y entradilla cortas): ' + JSON.stringify(dg))
    await answer(ana, 0, 1) // Cancelar
    await waitFor(async () => (await toasts(ana)).some((t) => /No has confirmado/.test(t)), 10000, 'Ana se entera de que no se comparte')
    await sleep(1200)
    if ((await count(beto, '[data-ports-chip]')) || (await count(carla, '[data-ports-chip]'))) throw new Error('si Ana cancela, nadie ve ninguna oferta')
    ok('desde el aviso hay UNA sola confirmación, breve (toda la sala, el foco en «Ahora no») y cancelarla no comparte nada')
    await openModal(ana)
    await ana.page.waitForSelector('[data-detected=prueba]')
    if (await ana.page.locator('[data-f=port]').isVisible()) throw new Error('lo avanzado empieza plegado')
    await ana.page.locator('[data-game=prueba]').click()
    await waitFor(async () => (await dialogs(ana)).length === 2, 15000, 'confirmación desde la tarjeta')
    await answer(ana, 1, 0) // Compartir
    await waitFor(async () => (await count(ana, '[data-share]')) === 1 && (await count(ana, '[data-detected=prueba]')) === 0, 15000, 'compartido y la tarjeta se retira')
    ok('desde la tarjeta «Tu servidor»: un clic, una confirmación y la sala entera lo tiene compartido')
    await waitFor(async () => (await toasts(beto)).some((t) => /Ana comparte «Juego de prueba»/.test(t)) && (await toasts(carla)).some((t) => /Ana comparte «Juego de prueba»/.test(t)), 20000, 'toda la sala recibe la oferta')
    await beto.page.locator('.toast-action', { hasText: 'Unirme' }).click()
    await waitFor(async () => (await toasts(beto)).some((t) => /Listo\. En el juego conéctate a 127\.0\.0\.1:\d+/.test(t)), 15000, 'Beto sabe a qué dirección conectarse')
    const joined = /127\.0\.0\.1:(\d+)/.exec((await toasts(beto)).find((t) => /Listo\. En el juego/.test(t)))
    if ((await talk(Number(joined[1]), 'con un clic')) !== 'con un clic') throw new Error('el eco debe volver igual')
    ok('Beto pulsa «Unirme» en el aviso: se abre el túnel, se le dice qué dirección usar (y se copia) y llega al servidor de Ana')
    await ana.page.locator('[data-stop]').click()
    await waitFor(async () => (await count(ana, '[data-share]')) === 0 && (await count(beto, '[data-ports-chip]')) === 0 && (await count(carla, '[data-ports-chip]')) === 0, 20000, 'todo se retira')
    await closeModal(ana)
    await nativeDialog(ana) // los diálogos de lo que sigue se cuentan desde cero

    // ── Avanzado: quién debería alojar (latencias reales entre las tres instancias) ──
    await openModal(ana)
    await openAdv(ana)
    await waitFor(async () => /Lo mejor es que/.test((await ana.page.locator('.hostpick-verdict').textContent().catch(() => '')) || ''), 90000, 'recomendación de quién aloja')
    if ((await count(ana, 'tr[data-cand]')) !== 3 || (await count(ana, '[data-player]')) !== 3) throw new Error('con tres personas conectadas hay tres candidatos y tres jugadores')
    if (!/\d+ ms/.test(await ana.page.locator('tr[data-cand].best').textContent())) throw new Error('el mejor candidato enseña su latencia en ms')
    await ana.page.locator('[data-player]', { hasText: 'Carla' }).click()
    await waitFor(async () => (await count(ana, 'tr[data-cand]')) === 2, 10000, 'sin Carla solo quedan dos candidatos')
    await ana.page.locator('[data-player]', { hasText: 'Carla' }).click()
    await waitFor(async () => (await count(ana, 'tr[data-cand]')) === 3, 10000, 'con Carla otra vez, tres')
    await ana.page.screenshot({ path: path.join(__dirname, 'shots', 'puertos.png') }).catch(() => {})
    ok('«Quién debería alojar»: con tres equipos reales sale una recomendación con latencias medidas, y se puede quitar a quien no juegue')

    // ── Sin confirmación no se comparte nada ──
    // escribir DESPACIO atravesando varios redibujados del cuadro (cada 2 s): el campo no debe perder el foco ni lo escrito
    await ana.page.locator('[data-f=name]').click()
    await ana.page.keyboard.type('Mi serv', { delay: 20 })
    await sleep(2600)
    await ana.page.keyboard.type('idor', { delay: 20 })
    if ((await ana.page.locator('[data-f=name]').inputValue()) !== 'Mi servidor' || !(await ana.page.evaluate(() => document.activeElement?.dataset?.f === 'name'))) throw new Error('el campo perdió lo escrito o el foco al redibujarse el cuadro')
    ok('escribiendo despacio en el formulario no se pierde ni el texto ni el foco aunque el cuadro se actualice')
    await ana.page.fill('[data-f=port]', String(port))
    await ana.page.locator('[data-who]', { hasText: 'Beto' }).click()
    await ana.page.locator('[data-go=share]').click()
    await waitFor(async () => (await dialogs(ana)).length === 1, 15000, 'confirmación en Ana')
    let d = (await dialogs(ana))[0]
    if (d.focus !== 'cancel' || d.confirm !== 'Compartir' || d.cancel !== 'Ahora no') throw new Error('la confirmación debe cancelar por defecto: ' + JSON.stringify(d))
    if (!new RegExp(`Puerto ${port}`).test(d.chip) || !/con Beto/.test(d.question) || d.details.some((x) => /Carla/.test(x)) || !d.details.some((x) => /como si estuviera sentado en tu propio equipo/.test(x)) || !/Nadie ve tu dirección IP/.test(d.lead)) throw new Error('la confirmación debe decir qué puerto, con quién y qué implica:\n' + JSON.stringify(d))
    if (d.checkbox || d.okDisabled) throw new Error('un puerto normal no pide casilla de riesgo')
    ok('Ana ve una confirmación propia de Pchat que dice qué puerto y con quién (lo técnico, tras «Más detalles»), con el foco en «Ahora no»')
    await answer(ana, 0, 1) // Cancelar
    await waitFor(async () => (await toasts(ana)).some((t) => /No has confirmado/.test(t)), 10000, 'Ana se entera de que no se comparte')
    await sleep(1500)
    if ((await count(beto, '[data-portsChip], [data-ports-chip]')) || (await toasts(beto)).some((t) => /Ana comparte «Mi servidor»/.test(t))) throw new Error('si Ana cancela, Beto no debe ver ninguna oferta')
    ok('si se cancela la confirmación no se comparte nada y nadie recibe oferta')

    // ── Confirmar ──
    await ana.page.locator('[data-go=share]').click()
    await waitFor(async () => (await dialogs(ana)).length === 2, 15000, 'segundo diálogo')
    await answer(ana, 1, 0) // Compartir
    await waitFor(async () => (await count(ana, '[data-share]')) === 1, 15000, 'tarjeta de lo que Ana comparte')
    await waitFor(async () => (await toasts(beto)).some((t) => /Ana comparte «Mi servidor»/.test(t)), 20000, 'Beto recibe la oferta')
    await waitFor(async () => (await count(beto, '[data-ports-chip]')) === 1, 10000, 'barra lateral de Beto')
    if ((await toasts(carla)).some((t) => /Ana comparte «Mi servidor»/.test(t)) || (await count(carla, '[data-ports-chip]'))) throw new Error('Carla no está en la lista: no debe enterarse de nada')
    ok('Beto (elegido) recibe la oferta y su barra lateral lo muestra; Carla (no elegida) no ve nada')
    if (!(await count(ana, '[data-ports-chip]'))) throw new Error('mientras compartes, la barra lateral lo recuerda')

    // ── Beto lo usa ──
    await openModal(beto)
    await beto.page.locator('[data-use]').click()
    await waitFor(async () => (await count(beto, '.ports-addr code')) === 1, 15000, 'Beto ve la dirección local')
    const addr = (await beto.page.locator('.ports-addr code').textContent()).trim()
    const m = /^127\.0\.0\.1:(\d+)$/.exec(addr)
    if (!m) throw new Error('la dirección debe ser 127.0.0.1:puerto, no ' + addr)
    const echo = await talk(Number(m[1]), 'hola por el túnel')
    if (echo !== 'hola por el túnel') throw new Error('el eco debe volver igual: ' + echo)
    ok('Beto pulsa «Usar», se abre SOLO 127.0.0.1 y lo que envía llega al servicio de Ana y vuelve')
    await waitFor(async () => (await toasts(ana)).some((t) => /Beto se ha conectado a «Mi servidor»/.test(t)), 10000, 'Ana se entera de que alguien se conecta')
    ok('Ana recibe un aviso cada vez que alguien se conecta a lo que comparte')

    // ── Puerto delicado: hace falta marcar la casilla de riesgo ──
    await closeModal(beto)
    await ana.page.fill('[data-f=port]', '2375')
    await ana.page.fill('[data-f=name]', 'Docker')
    await ana.page.locator('[data-who]', { hasText: 'Beto' }).click()
    await ana.page.locator('[data-go=share]').click()
    await waitFor(async () => (await dialogs(ana)).length === 3, 15000, 'diálogo del puerto delicado')
    d = (await dialogs(ana))[2]
    if (!d.checkbox || !d.okDisabled || !d.danger || !/Docker/.test(d.question) || !/Docker/.test(d.warning)) throw new Error('un puerto delicado exige casilla desmarcada, botón apagado y aviso en rojo: ' + JSON.stringify(d))
    await answer(ana, 2, 0).then(() => { throw new Error('el botón «Compartir» debía estar apagado sin la casilla') }, () => {}) // sin marcar la casilla no se puede ni pulsar
    await answer(ana, 2, 1) // y se cancela
    await waitFor(async () => (await toasts(ana)).filter((t) => /No has confirmado/.test(t)).length >= 2, 10000, 'sin casilla no se comparte')
    if ((await count(ana, '[data-share]')) !== 1) throw new Error('sin la casilla de riesgo no se comparte el puerto delicado')
    ok('en un puerto delicado (Docker) el botón de compartir está apagado hasta marcar la casilla de riesgo: sin ella NO se comparte nada')

    // ── Dejar de compartir corta todo ──
    const conn = net_.connect({ host: '127.0.0.1', port: Number(m[1]) })
    await new Promise((r) => conn.once('connect', r))
    conn.write('x'); await new Promise((r) => conn.once('data', r))
    await ana.page.locator('[data-stop]').click()
    await waitFor(() => new Promise((r) => { if (conn.destroyed) return r(true); conn.once('close', () => r(true)); conn.once('end', () => { conn.destroy(); r(true) }); setTimeout(() => r(false), 100) }), 15000, 'la conexión de Beto se corta')
    await waitFor(async () => (await toasts(beto)).some((t) => /Ana ha dejado de compartir «Mi servidor»/.test(t)), 15000, 'Beto se entera')
    await waitFor(async () => (await count(beto, '[data-offer]')) === 0 && (await count(ana, '[data-share]')) === 0, 15000, 'ya no hay nada')
    await waitFor(() => talk(Number(m[1]), 'otra vez').then(() => false, () => true), 10000, 'el puerto local de Beto ya no existe')
    ok('«Dejar de compartir»: Beto lo sabe, su conexión se corta y su puerto local desaparece')

    // ── Beto puede no querer ofertas ──
    // (ya van cinco intentos de compartir seguidos —cada uno abre un diálogo—: el límite, a propósito, deja uno cada 12 s a partir de ahí)
    await sleep(13000)
    await beto.page.evaluate(() => window.humble.setSettings({ portsAccept: false }))
    await ana.page.fill('[data-f=port]', String(port))
    if (!(await ana.page.locator('[data-who].on').count())) await ana.page.locator('[data-who]', { hasText: 'Beto' }).click()
    await ana.page.locator('[data-go=share]').click()
    await waitFor(async () => (await dialogs(ana)).length === 4, 15000, 'cuarto diálogo').catch(async (e) => { throw new Error(e.message + ' · avisos de Ana: ' + JSON.stringify(await toasts(ana))) })
    await answer(ana, 3, 0)
    await waitFor(async () => (await count(ana, '[data-share]')) === 1, 15000, 'Ana comparte de nuevo')
    await sleep(2500)
    if ((await count(beto, '[data-ports-chip]')) || (await toasts(beto)).filter((t) => /comparte «Mi servidor»/.test(t)).length > 1) throw new Error('con las ofertas desactivadas Beto no debe ver nada nuevo')
    ok('con «Mostrar los puertos que comparten mis amigos» desactivado, Beto no ve la oferta')
  } catch (e) {
    await capturarFallo('e2e2-puertos')
    throw e
  } finally {
    svc.close(); gsvc.close()
    for (const c of conns) c.destroy()
    for (const c of gameConns) c.destroy()
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

/** Servidores de juego propios: Ana elige la carpeta de su servidor (nada se descarga), Pchat lo enciende de verdad (servidor falso con procesos y puertos reales), lo abre a la sala con UNA confirmación y sus amigos entran. */
async function servidores() {
  const net_ = require('net')
  const net = await startNet()
  const apps = []
  const toasts = (p) => p.page.locator('.toast').allTextContents()
  const openModal = async (p) => {
    await p.page.locator('.sb-header').click()
    await p.page.locator('.ctx-item', { hasText: 'Jugar juntos' }).click()
    await p.page.waitForSelector('[data-ports-modal]')
  }
  const closeModal = (p) => p.page.locator('.modal.ports .modal-foot .btn.brand').first().click()
  // «Crear mi servidor» → juego → «Ya tengo la carpeta» (el diálogo del sistema lo sustituye HUMBLECHAT_GS_PICK_DIR)
  const crear = async (p, game) => {
    await p.page.locator('[data-srv-new]').click()
    await p.page.locator(`[data-wz-game=${game}]`).click()
    await p.page.locator('[data-wz-folder]').click()
    await p.page.waitForSelector('[data-srv-create]')
  }
  // captura sin los avisos flotantes (que en la prueba se apilan y tapan la tarjeta)
  const shot = async (p, name) => {
    const st = await p.page.addStyleTag({ content: '.toast{opacity:0!important}' })
    await p.page.screenshot({ path: path.join(__dirname, 'shots', name) }).catch(() => {})
    await st.evaluate((e) => e.remove())
  }
  const base = 41000 + Math.floor(Math.random() * 15000)
  // una conexión que se queda abierta (un jugador dentro del servidor)
  const player = (port, name) => new Promise((resolve, reject) => {
    const s = net_.connect({ host: '127.0.0.1', port })
    const t = setTimeout(() => { s.destroy(); reject(new Error('sin respuesta del servidor')) }, 15000)
    s.on('data', (d) => { if (/WELCOME/.test(d.toString())) { clearTimeout(t); resolve(s) } })
    s.on('error', (e) => { clearTimeout(t); reject(e) })
    s.write(`hello ${name}\n`)
  })
  // La carpeta del servidor de Ana: lo que tendría una persona (el .jar y su configuración). El «juego» que se ejecuta es el servidor falso.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-e2e-srv-'))
  fs.writeFileSync(path.join(folder, 'server.jar'), 'no es un jar de verdad')
  fs.writeFileSync(path.join(folder, 'server.properties'), `motd=Nuestro mundo\nserver-port=${base}\nmax-players=10\n`)
  fs.mkdirSync(path.join(folder, 'world'))
  fs.writeFileSync(path.join(folder, 'world', 'level.dat'), 'mi mundo')
  fs.writeFileSync(path.join(folder, 'whitelist.json'), JSON.stringify([{ uuid: 'a', name: 'Beto' }, { uuid: 'b', name: 'Carla' }]))
  fs.writeFileSync(path.join(folder, 'ops.json'), JSON.stringify([{ uuid: 'c', name: 'Ana', level: 4 }]))
  fs.writeFileSync(path.join(folder, 'banned-players.json'), JSON.stringify([{ uuid: 'd', name: 'Troll', reason: 'Molestar al resto' }]))
  // otra carpeta que no es de ningún juego conocido, con un script
  const otra = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-e2e-otro-'))
  // el script de arranque que reconoce cada sistema: .sh en Linux, .cmd en Windows (allí Pchat no propone .sh)
  const scriptOtro = process.platform === 'win32' ? 'arrancar.cmd' : 'arrancar.sh'
  fs.writeFileSync(path.join(otra, scriptOtro), process.platform === 'win32' ? '@echo off\r\nping -n 1000 127.0.0.1 >nul\r\n' : '#!/bin/sh\nsleep 1000\n')
  // una carpeta de Terraria: el programa (falso: el que se ejecuta es el servidor falso con su mismo formato de consola) y un mundo
  const terra = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-e2e-terraria-'))
  fs.writeFileSync(path.join(terra, process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'), 'no es el juego de verdad', { mode: 0o755 })
  fs.mkdirSync(path.join(terra, 'Worlds')); fs.writeFileSync(path.join(terra, 'Worlds', 'Casa.wld'), 'mi mundo de terraria')
  try {
    console.log('Servidores de juego propios (elegir carpeta, encender, abrir a la sala, entrar, apagar y quitar)')
    const env = { HUMBLECHAT_FAKE_GAME: '1', HUMBLECHAT_FAKE_GAME_BOOT_MS: '2500', HUMBLECHAT_GS_PICK_DIR: folder }
    apps.push(await launch(net, 'Ana', { env }))
    for (const name of ['Beto', 'Carla']) apps.push(await launch(net, name))
    const [ana, beto, carla] = apps
    for (const p of apps) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 40000, p.name + ' ve a los 3')
    for (const p of apps) vigilarConfirmaciones(p)

    // ── Sin servidor: una invitación clara a elegir la carpeta ──
    await openModal(ana)
    await ana.page.waitForSelector('[data-srv-empty]')
    if (!/Enciende tu servidor desde Pchat/.test(await ana.page.locator('[data-srv-empty]').textContent())) throw new Error('el panel vacío invita a elegir la carpeta del servidor')
    if (!/instale por ti/.test(await ana.page.locator('[data-srv-empty]').textContent())) throw new Error('el panel vacío ofrece la instalación automática')
    ok('«Jugar juntos» sin servidores invita a crear uno (instalado por Pchat o con tu carpeta)')

    // ── El asistente da las dos opciones: instalarlo (solo Minecraft) o traer la carpeta ──
    await ana.page.locator('[data-srv-new]').click()
    await ana.page.waitForSelector('[data-srv-wizard]')
    if ((await count(ana, '[data-wz-game]')) < 10) throw new Error('el asistente enseña los juegos con su emblema')
    await ana.page.locator('[data-wz-game=terraria]').click()
    if ((await count(ana, '[data-wz-auto]')) !== 0 || (await count(ana, '[data-wz-folder]')) !== 1) throw new Error('otros juegos solo ofrecen traer la carpeta')
    await ana.page.locator('.wz .modal-foot .btn.secondary').click() // Atrás
    await ana.page.locator('[data-wz-game=minecraft]').click()
    if ((await count(ana, '[data-wz-auto]')) !== 1 || (await count(ana, '[data-wz-folder]')) !== 1) throw new Error('Minecraft ofrece las dos: instalarlo o traer la carpeta')
    await shot(ana, 'servidores-asistente.png')
    ok('el asistente ofrece instalar Minecraft por ti o usar tu carpeta; el resto de juegos, solo la carpeta')
    await ana.page.locator('.wz .modal-foot .btn.secondary').click() // Atrás
    await ana.page.locator('.wz .modal-foot .btn.secondary').click() // Cancelar
    await waitFor(async () => (await count(ana, '[data-srv-wizard]')) === 0, 5000, 'se cierra el asistente')

    // ── Elegir carpeta: Pchat reconoce el juego y propone el archivo; el resto, automático ──
    await crear(ana, 'minecraft')
    const go = ana.page.locator('[data-go=srvCreate]')
    if (!/Minecraft/.test(await ana.page.locator('[data-srv-create] h2').textContent())) throw new Error('se reconoce Minecraft por la carpeta')
    const opts = await ana.page.locator('[data-f=srvFile] option').allTextContents()
    if (opts.length !== 1 || !/server\.jar/.test(opts[0])) throw new Error('se propone server.jar: ' + opts)
    if (opts.some((t) => t.includes(folder))) throw new Error('la interfaz no debe ver rutas completas')
    if (!(await go.isDisabled())) throw new Error('sin aceptar el EULA no se puede crear')
    if (!/de Ana/.test(await ana.page.locator('[data-f=srvName]').inputValue())) throw new Error('el nombre viene propuesto')
    if (await ana.page.locator('[data-f=srvRam]').isVisible()) throw new Error('memoria y argumentos están en «Avanzado», plegado')
    if (await ana.page.locator('[data-f=srvOffline]').isChecked()) throw new Error('las cuentas no premium vienen desactivadas')
    await ana.page.locator('[data-f=srvName]').fill('Nuestro mundo')
    await ana.page.locator('[data-f=srvEula]').check()
    if (await go.isDisabled()) throw new Error('con el EULA aceptado ya se puede crear')
    await shot(ana, 'servidores-crear.png')
    await go.click()
    await ana.page.waitForSelector('[data-server]', { timeout: 15000 })
    await waitFor(async () => /Arrancando/.test((await ana.page.locator('[data-server]').textContent()) || ''), 8000, 'se ve «Arrancando»')
    await shot(ana, 'servidores-arrancando.png')
    ok('Elegir carpeta: se reconoce el juego y el archivo, nombre + EULA y listo; el servidor aparece «Arrancando»')
    if (!fs.readFileSync(path.join(folder, 'server.properties'), 'utf8').includes('server-ip=127.0.0.1')) throw new Error('el servidor solo escucha en local (Pchat lo abre a la sala, no la red)')

    // ── Solo una confirmación, breve, y de la ventana propia ──
    await waitFor(async () => (await dialogosDe(ana)).length === 1, 40000, 'confirmación de abrir a la sala')
    const dg = (await dialogosDe(ana))[0]
    if (dg.focus !== 'cancel' || dg.confirm !== 'Abrir a la sala' || dg.cancel !== 'Ahora no' || !/Nuestro mundo/.test(dg.question) || !/toda la sala/.test(dg.question) || dg.checkbox || dg.warning) throw new Error('la confirmación de abrir el servidor: ' + JSON.stringify(dg))
    if (dg.points.length > 3 || dg.question.length > 80 || dg.lead.length > 220) throw new Error('la confirmación debe ser breve: ' + JSON.stringify(dg))
    await contestarDialogo(ana, 0, 0)
    await waitFor(async () => (await count(ana, '[data-server][data-status=running]')) === 1, 20000, 'servidor encendido')
    await waitFor(async () => (await count(ana, '[data-shared]')) === 1, 20000, 'abierto a la sala')
    await shot(ana, 'servidores-encendido.png')
    ok('el servidor arranca de verdad (en tu carpeta) y se abre a la sala con UNA confirmación breve (foco en «Ahora no»)')
    const port = await ana.page.evaluate(() => Number(/localhost:(\d+)/.exec(document.querySelector('[data-server] .srv-join code').textContent)?.[1]))
    if (port !== base) throw new Error('la tarjeta enseña la dirección para jugar uno mismo (localhost:puerto de su configuración): ' + port)
    ;(await player(port, 'Ana')).destroy() // quien lo monta también puede entrar, por su propia dirección

    // ── Los amigos reciben la invitación y entran de verdad ──
    await waitFor(async () => (await toasts(beto)).some((t) => /Ana comparte «Nuestro mundo»/.test(t)) && (await toasts(carla)).some((t) => /Ana comparte «Nuestro mundo»/.test(t)), 25000, 'toda la sala recibe la invitación')
    await openModal(beto)
    await beto.page.waitForSelector('[data-offer]')
    if (!/Te invitan a jugar/.test(await beto.page.locator('[data-ports-modal]').textContent())) throw new Error('Beto ve «Te invitan a jugar»')
    await beto.page.locator('[data-use]').click()
    await waitFor(async () => (await toasts(beto)).some((t) => /Listo\. En el juego conéctate a 127\.0\.0\.1:\d+/.test(t)), 15000, 'Beto sabe a dónde conectarse')
    const joined = /127\.0\.0\.1:(\d+)/.exec((await toasts(beto)).find((t) => /Listo\. En el juego/.test(t)))
    const socket = await player(Number(joined[1]), 'Beto')
    await waitFor(async () => /Beto/.test((await ana.page.locator('[data-server]').textContent()) || '') && /1 de 10 jugadores/.test((await ana.page.locator('[data-server]').textContent()) || ''), 20000, 'Ana ve a Beto dentro')
    ok('Beto pulsa «Unirme», entra por el túnel y Ana lo ve dentro («1 de 10 jugadores»)')
    await shot(ana, 'servidores-jugando.png')
    await shot(beto, 'servidores-amigo.png')
    socket.destroy()
    await closeModal(beto)

    // ── Apagar: se cierra a la sala; encender: se abre solo, sin volver a preguntar ──
    await ana.page.locator('[data-srv-stop]').click()
    await waitFor(async () => (await count(ana, '[data-server][data-status=stopped]')) === 1, 30000, 'apagado')
    await waitFor(async () => (await count(carla, '[data-ports-chip]')) === 0, 20000, 'la invitación se retira al apagar')
    await waitFor(() => require('../src/core/gamehost').portFree(port), 5000, 'puerto liberado al apagar')
    await ana.page.locator('[data-srv-start]').click()
    await waitFor(async () => (await count(ana, '[data-shared]')) === 1, 40000, 'se vuelve a abrir solo')
    if ((await dialogosDe(ana)).length !== 1) throw new Error('la segunda vez NO se pregunta otra vez')
    ok('apagar cierra la invitación y encender de nuevo la abre solo, sin volver a preguntar')

    // ── Nadie puede dar el permiso por la interfaz ──
    const keys = await ana.page.evaluate(() => Object.keys(window.humble).filter((k) => /consent|grant|confirm/i.test(k) && !/^recovery/.test(k)))
    if (keys.length) throw new Error('la interfaz no debe tener ningún canal para dar el permiso: ' + keys)
    const before = (await dialogosDe(ana)).length
    const attempt = ana.page.evaluate((p) => window.humble.portsCreate({ port: p, all: true, protos: ['tcp'], name: 'colado', confirmed: true }).then(() => 'creado', (e) => String(e.message)), base + 500)
    await waitFor(async () => (await dialogosDe(ana)).length === before + 1, 15000, 'aun con confirmed:true se pregunta')
    await contestarDialogo(ana, before, 1)
    if (!/No has confirmado/.test(await attempt)) throw new Error('portsCreate no debe aceptar «confirmed» desde la interfaz')
    ok('ni por IPC se puede saltar la confirmación: portsCreate con confirmed:true sigue preguntando y, si se cancela, no comparte')

    // ── La interfaz no puede mandar qué se ejecuta: ni archivo, ni carpeta, ni orden, ni «ya consentido» ──
    const forged = await ana.page.evaluate(() => window.humble.gsCreate({ pick: 'no-existe', cand: 0, name: 'x', port: 25999, file: '/bin/sh', dir: '/', cmd: 'calc', consented: true, open: true }).then(() => 'creado', (e) => String(e.message)))
    if (forged === 'creado') throw new Error('gsCreate no debe aceptar una elección que no salió del diálogo del sistema')
    ok('gsCreate rechaza una carpeta que no eligió el diálogo del sistema (ni archivo, ni orden, ni consentimiento inventados)')

    // ── Otra carpeta que Pchat no conoce: se pregunta el juego y el puerto ──
    await ana.app.evaluate((_, d) => { process.env.HUMBLECHAT_GS_PICK_DIR = d }, otra)
    await crear(ana, 'other')
    if (!/No he reconocido el juego/.test(await ana.page.locator('[data-srv-folder]').textContent())) throw new Error('una carpeta desconocida lo dice')
    const goOtro = ana.page.locator('[data-go=srvCreate]')
    if (!(await goOtro.isDisabled())) throw new Error('sin puerto no se puede añadir un juego desconocido')
    const optsOtro = await ana.page.locator('[data-f=srvFile] option').allTextContents()
    if (optsOtro.length !== 1 || !optsOtro[0].includes(scriptOtro)) throw new Error('se propone el script: ' + optsOtro)
    await ana.page.locator('[data-f=srvPort]').fill(String(base + 700))
    if (await goOtro.isDisabled()) throw new Error('con nombre y puerto ya se puede añadir')
    await shot(ana, 'servidores-otro-juego.png')
    await ana.page.locator('.modal.srv-create .modal-foot .btn.secondary').click()
    await waitFor(async () => (await count(ana, '[data-srv-create]')) === 0, 5000, 'se cierra el formulario')
    if ((await count(ana, '[data-server]')) !== 1) throw new Error('cancelar no añade nada')
    ok('una carpeta de un juego que no conoce pide el juego y el puerto (y cancelar no deja nada)')

    // ── El panel de administración del servidor (pestañas), dentro de «Jugar juntos» ──
    const svId = await ana.page.locator('[data-server]').getAttribute('data-server')
    const tab = async (p, t) => { await p.page.locator(`[data-ws-tab=${t}]`).click(); await p.page.waitForSelector(`[data-ws-pane=${t}]:not([hidden])`) }
    const logsDe = async () => (await ana.page.evaluate((i) => window.humble.gsLogs(i, 0, null), svId)).lines.map((x) => x.l)
    const consola = async () => await ana.page.locator('[data-cs-out]').innerText()
    const estado = () => ana.page.evaluate(() => window.humble.gsState().then((s) => s.servers[0]))
    await ana.page.locator('[data-srv-manage]').click()
    await ana.page.waitForSelector('[data-ws-server]')
    if ((await count(ana, '.modal-bg')) !== 1) throw new Error('el panel vive DENTRO de «Jugar juntos»: ninguna ventana flotante más')
    await waitFor(async () => /Tu servidor está encendido/.test((await ana.page.locator('[data-ws-pane=resumen]').textContent()) || ''), 15000, 'el resumen dice que está encendido')
    if (!(await ana.page.locator('[data-ws-pane=resumen] .ws-addr code').textContent()).includes('localhost:' + port)) throw new Error('el resumen enseña la dirección para jugar')
    if (!/Abierto a la sala/.test(await ana.page.locator('[data-ws-pane=resumen]').textContent())) throw new Error('el resumen cuenta que está abierto a la sala')
    await shot(ana, 'servidores-panel-resumen.png')
    ok('el panel del servidor se abre dentro del cuadro (sin ventanas flotantes): resumen con estado, dirección y sala')

    // Consola: registro en vivo, órdenes, atajos; el panel no se recrea al refrescar (conserva lo escrito y el desplazamiento)
    await tab(ana, 'consola')
    await waitFor(async () => /Done \(/.test(await consola()), 15000, 'la consola enseña el arranque')
    await ana.page.evaluate(() => { document.querySelector('[data-cs-out]').__marca = 1 })
    await ana.page.locator('[data-cs-in]').fill('borrador sin enviar')
    await sleep(4500) // dos refrescos de «Jugar juntos»
    if (!(await ana.page.evaluate(() => document.querySelector('[data-cs-out]').__marca === 1))) throw new Error('la consola se recreó al refrescar (debe actualizarse en su sitio)')
    if ((await ana.page.locator('[data-cs-in]').inputValue()) !== 'borrador sin enviar') throw new Error('el refresco borró lo que se estaba escribiendo')
    await ana.page.locator('[data-cs-in]').fill('list')
    await ana.page.keyboard.press('Enter')
    await waitFor(async () => /There are 0 of a max of 10 players online/.test(await consola()), 15000, 'respuesta a «list»')
    if (!(await ana.page.locator('[data-cs-out] .cmd').allTextContents()).some((t) => t.trim() === 'list')) throw new Error('la orden propia sale marcada')
    await ana.page.locator('[data-cs-quick=save]').click()
    await waitFor(async () => /Saved the game/.test(await consola()), 15000, 'el atajo «Guardar el mundo»')
    await shot(ana, 'servidores-panel-consola.png')
    ok('Consola: se ve el registro en vivo, se escriben órdenes (marcadas) y los atajos funcionan; refrescar no la recrea ni borra lo escrito')

    // Jugadores: listas del propio servidor, dentro ahora, y cada acción pasa a la consola (vetar pide un segundo clic)
    await tab(ana, 'jugadores')
    await waitFor(async () => (await count(ana, '[data-pl-listed=Beto]')) === 1 && (await count(ana, '[data-pl-listed=Carla]')) === 1, 15000, 'la lista blanca de la carpeta')
    await ana.page.locator('[data-pl-tab=ops]').click()
    if ((await count(ana, '[data-pl-listed=Ana]')) !== 1) throw new Error('los operadores de la carpeta salen')
    await ana.page.locator('[data-pl-tab=banned]').click()
    if (!/Troll/.test(await ana.page.locator('[data-ws-pane=jugadores]').textContent()) || !/Molestar al resto/.test(await ana.page.locator('[data-ws-pane=jugadores]').textContent())) throw new Error('los vetados salen con su motivo')
    await ana.page.locator('[data-pl-tab=whitelist]').click()
    await ana.page.locator('[data-pl-name]').fill('Mal nombre!')
    await ana.page.locator('[data-pl-add]').click()
    await waitFor(async () => (await toasts(ana)).some((t) => /Ese nombre no vale/.test(t)), 8000, 'un nombre no válido se rechaza')
    if ((await logsDe()).some((l) => /Mal nombre/.test(l))) throw new Error('un nombre no válido no llega a la consola')
    await ana.page.locator('[data-pl-name]').fill('Zoe')
    await ana.page.locator('[data-pl-add]').click()
    await waitFor(async () => (await logsDe()).includes('› whitelist add Zoe'), 10000, 'añadir a la lista blanca escribe la orden')
    const dentro = [await player(port, 'Beto'), await player(port, 'Dani')]
    await waitFor(async () => (await count(ana, '[data-pl-online=Beto]')) === 1 && (await count(ana, '[data-pl-online=Dani]')) === 1, 20000, 'Beto y Dani salen en «Dentro ahora»')
    await shot(ana, 'servidores-panel-jugadores.png')
    await ana.page.locator('[data-pl-kick=Beto]').click()
    await waitFor(async () => (await logsDe()).includes('› kick Beto'), 10000, 'expulsar escribe la orden')
    await waitFor(async () => (await count(ana, '[data-pl-online=Beto]')) === 0, 15000, 'Beto sale de la lista al ser expulsado')
    await ana.page.locator('[data-pl-ban=Dani]').click()
    if (!(await ana.page.locator('[data-pl-ban=Dani]').evaluate((e) => e.classList.contains('arm')))) throw new Error('vetar pide un segundo clic')
    if ((await logsDe()).includes('› ban Dani')) throw new Error('el primer clic de «Vetar» no debe mandar nada')
    await ana.page.locator('[data-pl-ban=Dani]').click()
    await waitFor(async () => (await logsDe()).includes('› ban Dani'), 10000, 'el segundo clic veta')
    for (const c of dentro) c.destroy()
    ok('Jugadores: listas de la carpeta, quién está dentro, añadir/expulsar/vetar (con segundo clic) escriben la orden correcta en la consola')

    // Acceso: quién de la sala puede entrar (solo restringe); a quien se quita se le retira la oferta
    await tab(ana, 'acceso')
    await waitFor(async () => (await count(ana, '[data-ac-member]')) === 2, 15000, 'los dos amigos')
    await ana.page.locator('[data-ac-mode=list]').click()
    await waitFor(async () => (await count(ana, '[data-ac-toggle]')) === 2, 15000, 'un interruptor por persona')
    let ac = (await estado()).access
    if (ac.mode !== 'list' || ac.allow.length !== 2) throw new Error('al elegir personas se parte de TODAS: ' + JSON.stringify(ac))
    const idCarla = await ana.page.locator('[data-ac-member]', { hasText: 'Carla' }).getAttribute('data-ac-member')
    const ofertas = (p) => p.page.evaluate(() => window.humble.portsState().then((s) => s.offers.length))
    await ana.page.locator(`[data-ac-toggle="${idCarla}"]`).click()
    await waitFor(async () => { const a = (await estado()).access; return a.allow.length === 1 && !a.allow.includes(idCarla) }, 15000, 'Carla sale de la lista')
    await waitFor(async () => (await ofertas(carla)) === 0, 25000, 'a Carla se le retira la oferta')
    if ((await ofertas(beto)) === 0) throw new Error('Beto conserva la suya')
    await shot(ana, 'servidores-panel-acceso.png')
    await ana.page.locator('[data-ac-mode=all]').click()
    await waitFor(async () => (await ofertas(carla)) > 0, 30000, 'con «toda la sala» Carla la vuelve a recibir')
    ok('Acceso: «solo las personas que elija» retira la oferta a quien se quita (y «toda la sala» la devuelve)')

    // Mundos y archivos: el mundo con su tamaño, el explorador de solo lectura y el visor de texto
    await tab(ana, 'archivos')
    await waitFor(async () => (await count(ana, '[data-world=world]')) === 1, 15000, 'el mundo')
    await ana.page.locator('[data-world=world] button', { hasText: 'Ver archivos' }).click()
    await waitFor(async () => (await count(ana, '[data-fb-entry="level.dat"]')) === 1, 15000, 'dentro de la carpeta del mundo')
    await ana.page.locator('[data-fb-entry="level.dat"]').click()
    await waitFor(async () => /mi mundo/.test((await ana.page.locator('[data-fb-view]').textContent()) || ''), 10000, 'el visor enseña el archivo')
    if ((await ana.page.locator('[data-ws-pane=archivos]').textContent()).includes(folder)) throw new Error('el explorador no enseña rutas completas')
    await shot(ana, 'servidores-panel-archivos.png')
    await ana.page.locator('[data-fb-view] button', { hasText: 'Cerrar' }).click()
    await waitFor(async () => (await count(ana, '[data-fb-view]')) === 0 && (await count(ana, '[data-fb-entry="level.dat"]')) === 1, 10000, 'se cierra el visor')
    ok('Mundos y archivos: el mundo con su tamaño, se navega por la carpeta y se lee un archivo (solo lectura, sin rutas completas)')

    // Copias: en caliente con el servidor encendido, borrar con segundo clic y restaurar solo con el servidor apagado
    await tab(ana, 'copias')
    await ana.page.locator('[data-bk-create]').click()
    await waitFor(async () => (await count(ana, '[data-backup]')) === 1, 25000, 'copia en caliente')
    const lg = await logsDe()
    if (!lg.includes('› save-off') || !lg.includes('› save-on')) throw new Error('la copia en caliente pausa el guardado y lo reanuda: ' + lg.slice(-8))
    if (!(await ana.page.locator('[data-bk-restore]').isDisabled())) throw new Error('con el servidor encendido no se puede restaurar')
    await ana.page.locator('[data-bk-delete]').click()
    if (!(await ana.page.locator('[data-bk-delete]').evaluate((e) => e.classList.contains('arm'))) || (await count(ana, '[data-backup]')) !== 1) throw new Error('borrar pide un segundo clic')
    await ana.page.locator('[data-bk-delete]').click()
    await waitFor(async () => (await count(ana, '[data-backup]')) === 0, 15000, 'copia borrada')
    await ana.page.locator('[data-bk-create]').click()
    await waitFor(async () => (await count(ana, '[data-backup]')) === 1, 25000, 'segunda copia')
    await shot(ana, 'servidores-panel-copias.png')
    await ana.page.locator('[data-srv-stop]').click()
    await waitFor(async () => (await count(ana, '.ws.off')) === 1, 30000, 'apagado desde el panel')
    fs.writeFileSync(path.join(folder, 'world', 'level.dat'), 'cambiado')
    await waitFor(async () => !(await ana.page.locator('[data-bk-restore]').isDisabled()), 10000, 'apagado, ya se puede restaurar')
    const antes = (await dialogosDe(ana)).length
    await ana.page.locator('[data-bk-restore]').click()
    await waitFor(async () => (await dialogosDe(ana)).length === antes + 1, 15000, 'confirmación de restaurar')
    const dr = (await dialogosDe(ana))[antes]
    if (dr.focus !== 'cancel' || dr.confirm !== 'Restaurar' || !/Nuestro mundo/.test(dr.question)) throw new Error('la confirmación de restaurar: ' + JSON.stringify(dr))
    await contestarDialogo(ana, antes, 1) // cancelar: no se toca nada
    await sleep(800)
    if (fs.readFileSync(path.join(folder, 'world', 'level.dat'), 'utf8') !== 'cambiado') throw new Error('cancelar no restaura')
    await waitFor(async () => !(await ana.page.locator('[data-bk-restore]').isDisabled()), 10000, 'el botón vuelve')
    await ana.page.locator('[data-bk-restore]').click()
    await waitFor(async () => (await dialogosDe(ana)).length === antes + 2, 15000, 'segunda confirmación')
    await contestarDialogo(ana, antes + 1, 0)
    await waitFor(async () => fs.readFileSync(path.join(folder, 'world', 'level.dat'), 'utf8') === 'mi mundo', 20000, 'el mundo vuelve a como estaba')
    await waitFor(async () => (await count(ana, '[data-backup][data-kind=previa]')) === 1, 15000, 'queda una copia «previa» para deshacer')
    ok('Copias: en caliente (pausa y reanuda el guardado), borrar con segundo clic, restaurar solo apagado, con la ventana propia (cancelar no toca nada) y con una copia «previa» para deshacer')

    // Opciones: cambios por lotes que se guardan (y se validan en el proceso principal)
    await tab(ana, 'opciones')
    await waitFor(async () => (await count(ana, '[data-opt=difficulty]')) === 1, 15000, 'las opciones del juego')
    if (await ana.page.locator('[data-opt-bar]').isVisible()) throw new Error('sin cambios no hay barra de guardar')
    await ana.page.locator('[data-opt=difficulty]').selectOption('hard')
    await ana.page.locator('[data-opt-name]').fill('Mundo de Ana')
    if (!(await ana.page.locator('[data-opt-bar]').isVisible())) throw new Error('con cambios sale la barra de guardar')
    await ana.page.locator('[data-opt=view-distance]').fill('99')
    await ana.page.locator('[data-opt-save]').click()
    await waitFor(async () => (await toasts(ana)).some((t) => /va de 3 a 32/.test(t)), 10000, 'el proceso principal rechaza un valor fuera de rango')
    if (/difficulty=hard/.test(fs.readFileSync(path.join(folder, 'server.properties'), 'utf8'))) throw new Error('nada se guarda si algo no vale')
    await ana.page.locator('[data-opt=view-distance]').fill('12')
    await shot(ana, 'servidores-panel-opciones.png')
    await ana.page.locator('[data-opt-save]').click()
    await waitFor(async () => /difficulty=hard/.test(fs.readFileSync(path.join(folder, 'server.properties'), 'utf8')) && /view-distance=12/.test(fs.readFileSync(path.join(folder, 'server.properties'), 'utf8')), 15000, 'las opciones se guardan en server.properties')
    await waitFor(async () => (await ana.page.locator('.ws-name').textContent()) === 'Mundo de Ana', 10000, 'el nombre nuevo')
    await waitFor(async () => !(await ana.page.locator('[data-opt-bar]').isVisible()), 10000, 'la barra se esconde al guardar')
    ok('Opciones: los cambios se guardan por lotes, se validan fuera de la interfaz y el resto de server.properties se conserva')

    // Políticas: se guardan al momento
    await tab(ana, 'politicas')
    const politica = async () => (await estado()).policy
    await ana.page.locator('[data-pol-auto-stop]').click()
    await waitFor(async () => (await politica()).autoStopMin === 30, 10000, 'apagado automático (30 min)')
    await ana.page.locator('[data-pol-stop-min]').selectOption('10')
    await waitFor(async () => (await politica()).autoStopMin === 10, 10000, 'apagado a los 10 min')
    await ana.page.locator('[data-pol-backup]').click()
    await waitFor(async () => (await politica()).backupEveryH === 6, 10000, 'copias cada 6 h')
    await ana.page.locator('[data-pol-keep]').selectOption('3')
    await waitFor(async () => (await politica()).backupKeep === 3, 10000, 'guardar las últimas 3')
    await ana.page.locator('[data-pol-on-stop]').click()
    await ana.page.locator('[data-pol-auto-restart]').click()
    await waitFor(async () => { const p = await politica(); return p.backupOnStop === true && p.autoRestart === true }, 10000, 'copia al apagar y reinicio')
    await shot(ana, 'servidores-panel-politicas.png')
    await tab(ana, 'copias')
    if (!/Copias automáticas: cada 6 horas · una al apagarlo · se guardan las últimas 3/.test(await ana.page.locator('[data-ws-pane=copias]').textContent())) throw new Error('la pestaña de copias resume la política')
    ok('Políticas: apagado por inactividad, reinicio, copias cada N horas, cuántas guardar y copia al apagar se guardan al momento')

    // Encendido programado: la interfaz solo PIDE el horario; el servidor se enciende solo a la hora y no antes
    await tab(ana, 'politicas')
    await ana.page.locator('[data-sched-on]').click()
    await waitFor(async () => { const s = (await politica()).schedule; return s.on === true && s.days === 127 }, 10000, 'programación activada (todos los días)')
    await ana.page.waitForSelector('[data-sched-body]:not([hidden])')
    await ana.page.locator('[data-sched-day="6"]').click()
    await waitFor(async () => (await politica()).schedule.days === (127 ^ 64), 10000, 'sin los sábados')
    await ana.page.locator('[data-sched-day="6"]').click()
    await waitFor(async () => (await politica()).schedule.days === 127, 10000, 'sábados otra vez')
    await ana.page.locator('[data-sched-at]').fill('21:30')
    await waitFor(async () => (await politica()).schedule.at === 21 * 60 + 30, 10000, 'a las 21:30')
    await ana.page.locator('[data-sched-for]').selectOption('120')
    await waitFor(async () => (await politica()).schedule.forMin === 120, 10000, 'se apaga a las 2 horas')
    await waitFor(async () => /Próximo encendido: .*21:30.*2 horas después/.test((await ana.page.locator('[data-sched-next]').textContent()) || ''), 10000, 'el panel dice cuándo toca')
    await shot(ana, 'servidores-panel-programado.png')
    // una hora que ya pasó al activarla NO enciende nada por sorpresa: se pone el próximo minuto y se espera a que llegue
    const wait = new Date(); const next = new Date(wait.getTime() + (wait.getSeconds() >= 45 ? 120_000 : 60_000))
    const hhmm = String(next.getHours()).padStart(2, '0') + ':' + String(next.getMinutes()).padStart(2, '0')
    await ana.page.locator('[data-sched-for]').selectOption('0')
    await ana.page.locator('[data-sched-at]').fill(hhmm)
    await waitFor(async () => { const s = (await politica()).schedule; return s.at === next.getHours() * 60 + next.getMinutes() && s.forMin === 0 }, 10000, 'programado para el próximo minuto')
    if ((await estado()).status !== 'stopped') throw new Error('antes de la hora el servidor sigue apagado')
    await waitFor(async () => (await estado()).status === 'running', 150000, 'el servidor se enciende solo a la hora')
    await waitFor(async () => (await toasts(ana)).some((x) => /Es la hora: enciendo/.test(x)), 15000, 'aviso de encendido programado')
    ok('Encendido programado: días, hora y duración se guardan desde la interfaz, el panel dice cuándo toca y el servidor se enciende solo a la hora (no antes)')
    await ana.page.locator('[data-sched-on]').click()
    await waitFor(async () => (await politica()).schedule.on === false, 10000, 'programación apagada')
    await ana.page.locator('[data-srv-stop]').click()
    await waitFor(async () => (await estado()).status === 'stopped', 40000, 'apagado antes de seguir')

    // la política hace lo que dice: encender y reiniciar desde la cabecera → al apagarse (reinicio) queda una copia automática
    await tab(ana, 'copias')
    await waitFor(async () => (await count(ana, '[data-backup][data-kind=auto]')) >= 1, 30000, 'la copia del apagado de la prueba anterior («copia al apagarlo»)')
    const auto0 = await count(ana, '[data-backup][data-kind=auto]')
    await ana.page.locator('[data-srv-start]').click()
    await waitFor(async () => (await count(ana, '.ws.on')) === 1, 40000, 'encendido desde la cabecera')
    const run0 = (await estado()).run
    await ana.page.locator('[data-srv-restart]').click()
    await waitFor(async () => (await estado()).run > run0 && (await count(ana, '.ws.on')) === 1, 60000, 'reiniciado')
    await waitFor(async () => (await count(ana, '[data-backup][data-kind=auto]')) === Math.min(auto0 + 1, 3), 30000, 'copia automática al apagarse') // se guardan las últimas 3
    ok('Reiniciar desde la cabecera apaga y enciende; «copia al apagarlo» deja una copia automática')

    // volver a la lista: el servidor sigue ahí
    await ana.page.locator('[data-ws-back]').click()
    await ana.page.waitForSelector('[data-server]')
    if ((await count(ana, '[data-ws-server]')) !== 0) throw new Error('«Servidores» vuelve a la lista')

    // ── Quitar: Pchat deja de gestionarlo, pero NO borra tu carpeta ni tu mundo ──
    await ana.page.locator('[data-srv-manage]').click()
    await tab(ana, 'opciones')
    await ana.page.locator('[data-srv-remove]').click()
    await ana.page.locator('[data-opt-rm-backups]').check()
    await ana.page.locator('[data-srv-remove-yes]').click()
    await waitFor(async () => (await count(ana, '[data-server]')) === 0, 30000, 'sin servidores tras quitar')
    await waitFor(async () => (await count(carla, '[data-ports-chip]')) === 0, 20000, 'sin invitación tras quitar')
    if (!fs.existsSync(path.join(folder, 'world', 'level.dat')) || !fs.existsSync(path.join(folder, 'server.jar'))) throw new Error('quitar NO debe borrar los archivos del servidor')
    await waitFor(() => require('../src/core/gamehost').portFree(port), 8000, 'puerto liberado al quitar')
    await ana.page.waitForSelector('[data-srv-empty]', { timeout: 10000 })
    ok('Quitar apaga el servidor y lo retira de Pchat; la carpeta y el mundo siguen intactos')

    // ── Más juegos: Terraria con su propia plantilla (jugadores, opciones, copias), sin EULA y sin listas ──
    await ana.app.evaluate((_, d) => { process.env.HUMBLECHAT_GS_PICK_DIR = d }, terra)
    await crear(ana, 'terraria')
    if (!/Terraria/.test(await ana.page.locator('[data-srv-create] h2').first().textContent())) throw new Error('se reconoce Terraria en la carpeta')
    if ((await count(ana, '[data-f=srvEula]')) !== 0 || (await count(ana, '[data-f=srvOffline]')) !== 0) throw new Error('Terraria no pide EULA ni cuentas no premium (eso es de Minecraft)')
    await ana.page.locator('[data-f=srvName]').fill('Terraria de Ana')
    await ana.page.locator('[data-f=srvShare]').uncheck()
    await ana.page.locator('[data-srv-adv] summary').click()
    if ((await count(ana, '[data-f=srvMax]')) !== 1) throw new Error('Terraria sí lleva «Jugadores como máximo»')
    await ana.page.locator('[data-f=srvPort]').fill(String(base + 50))
    await ana.page.locator('[data-f=srvMax]').fill('6')
    await ana.page.locator('[data-go=srvCreate]').click()
    await waitFor(async () => (await count(ana, '[data-server][data-status=running]')) === 1, 40000, 'Terraria encendido')
    const cfgT = fs.readFileSync(path.join(terra, 'serverconfig.txt'), 'utf8')
    if (!new RegExp('^port=' + (base + 50) + '\\r?$', 'm').test(cfgT) || !/^maxplayers=6\r?$/m.test(cfgT) || !/^upnp=0\r?$/m.test(cfgT)) throw new Error('Pchat escribe puerto, jugadores y sin UPnP: ' + cfgT)
    if ((await count(ana, '[data-server] .srv-join')) < 1) throw new Error('la tarjeta enseña la dirección para jugar')
    await ana.page.locator('[data-srv-manage]').click()
    // Jugadores: quién está dentro y solo las acciones que Terraria tiene (sin listas ni operadores)
    await tab(ana, 'jugadores')
    const dani = await player(base + 50, 'Dani López')
    await waitFor(async () => (await count(ana, '[data-pl-online="Dani López"]')) === 1, 20000, 'Dani sale en «Dentro ahora» (nombre con espacio y tilde)')
    if ((await count(ana, '[data-pl-kick]')) !== 1 || (await count(ana, '[data-pl-ban]')) !== 1) throw new Error('Terraria: expulsar y vetar')
    if ((await count(ana, '[data-pl-op]')) !== 0 || (await count(ana, '[data-pl-tab]')) !== 0 || (await count(ana, '[data-pl-add]')) !== 0) throw new Error('Terraria no tiene operadores ni listas que gestionar desde aquí')
    await shot(ana, 'servidores-terraria-jugadores.png')
    await ana.page.locator('[data-pl-kick="Dani López"]').click()
    await waitFor(async () => (await count(ana, '[data-pl-online]')) === 0, 15000, 'Dani sale al ser expulsado')
    dani.destroy()
    // Consola: los atajos son los de Terraria y la orden llega tal cual
    await tab(ana, 'consola')
    await ana.page.locator('[data-cs-quick=playing]').click()
    await waitFor(async () => /No players connected/.test(await consola()), 15000, 'la respuesta de «playing» (formato de Terraria) sale en la consola')
    if (!(await ana.page.locator('[data-cs-out] .cmd').allTextContents()).some((x) => x.trim() === 'playing')) throw new Error('la orden propia sale marcada')
    if ((await count(ana, '[data-cs-quick=save]')) !== 1) throw new Error('hay atajo de guardar')
    // Opciones: las de Terraria (no las de Minecraft), validadas y guardadas en serverconfig.txt
    await tab(ana, 'opciones')
    await waitFor(async () => (await count(ana, '[data-opt=password]')) === 1 && (await count(ana, '[data-opt=npcstream]')) === 1, 15000, 'las opciones de Terraria')
    if ((await count(ana, '[data-opt=pvp]')) !== 0) throw new Error('nada de Minecraft en las opciones de Terraria')
    await ana.page.locator('[data-opt=password]').fill('secreto')
    await ana.page.locator('[data-opt=npcstream]').fill('99')
    await ana.page.locator('[data-opt-save]').click()
    await waitFor(async () => (await toasts(ana)).some((x) => /0 a 60/.test(x)), 10000, 'se rechaza un valor fuera de rango')
    if (/password=secreto/.test(fs.readFileSync(path.join(terra, 'serverconfig.txt'), 'utf8'))) throw new Error('nada se guarda si algo no vale')
    await ana.page.locator('[data-opt=npcstream]').fill('20')
    await ana.page.locator('[data-opt-save]').click()
    const cfgNow = () => fs.readFileSync(path.join(terra, 'serverconfig.txt'), 'utf8')
    await waitFor(async () => /^password=secreto\r?$/m.test(cfgNow()) && /^npcstream=20\r?$/m.test(cfgNow()), 15000, 'las opciones se guardan en serverconfig.txt')
    // Mundos y copias: solo la partida (la carpeta Worlds), no el programa del juego
    await tab(ana, 'archivos')
    await waitFor(async () => /Worlds/.test((await ana.page.locator('[data-ws-pane=archivos]').textContent()) || ''), 15000, 'el mundo de Terraria se ve')
    await tab(ana, 'copias')
    await ana.page.locator('[data-bk-create]').click()
    await waitFor(async () => (await count(ana, '[data-backup]')) === 1, 25000, 'copia de Terraria (en caliente)')
    await shot(ana, 'servidores-terraria-panel.png')
    ok('Terraria con su plantilla: sin EULA, puerto y jugadores en serverconfig.txt, jugadores con espacios y tildes, solo expulsar/vetar, atajos y opciones propios (validados) y copias solo de Worlds')
    await ana.page.locator('[data-ws-back]').click()
    await closeModal(ana)
  } catch (e) {
    await capturarFallo('e2e2-servidores')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
    fs.rmSync(folder, { recursive: true, force: true }); fs.rmSync(otra, { recursive: true, force: true }); fs.rmSync(terra, { recursive: true, force: true })
  }
}

/**
 * Alojamiento rotativo («Jugar juntos» → Administrar → Alojamiento), con dos Electron reales y el servidor falso (mismo formato de consola que Terraria).
 * Ana (carpeta con un mundo) lo activa con la ventana de confirmación; Beto (carpeta sin mundo) lo ve anunciado, elige su carpeta y acepta; el mundo viaja
 * de verdad por la red; alguien pide jugar y lo enciende UNO solo; el turno pasa con lo último que hizo quien lo alojaba; «Apagar para todos».
 */
async function alojamiento() {
  const net = await startNet()
  const apps = []
  const openModal = async (p) => {
    await p.page.locator('.sb-header').click()
    await p.page.locator('.ctx-item', { hasText: 'Jugar juntos' }).click()
    await p.page.waitForSelector('[data-ports-modal]')
  }
  const tab = async (p, t) => { await p.page.locator(`[data-ws-tab=${t}]`).click(); await p.page.waitForSelector(`[data-ws-pane=${t}]:not([hidden])`) }
  const shot = async (p, name) => {
    const st = await p.page.addStyleTag({ content: '.toast{opacity:0!important}' })
    await p.page.screenshot({ path: path.join(__dirname, 'shots', name) }).catch(() => {})
    await st.evaluate((e) => e.remove())
  }
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  const exe = process.platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'
  const programa = 'no es el juego de verdad'
  const carpeta = (mundo) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-e2e-rot-'))
    fs.writeFileSync(path.join(d, exe), programa, { mode: 0o755 })
    if (mundo) { fs.mkdirSync(path.join(d, 'Worlds')); for (const [k, v] of Object.entries(mundo)) fs.writeFileSync(path.join(d, 'Worlds', k), v) }
    return d
  }
  const mundoAna = crypto.randomBytes(150_000)
  const terraA = carpeta({ 'Casa.wld': mundoAna })
  const terraB = carpeta(null)
  const base = 42000 + Math.floor(Math.random() * 12000)
  // Plazos de la prueba (la aplicación solo acepta acortarlos)
  const rotEnv = {
    HUMBLECHAT_FAKE_GAME: '1', HUMBLECHAT_FAKE_GAME_BOOT_MS: '1200',
    HUMBLECHAT_ROT_LIMITS: JSON.stringify({ TICK_MS: 100, SNAP_MS: 1500, STALL_MS: 8000, RETRY_MS: 500, COOLDOWN_MS: 600, PASS_COOL_MS: 2500, DRAIN_MS: 4000, GRANT_MS: 30000 }),
    HUMBLECHAT_GAMES_LIMITS: JSON.stringify({ rotLease: { leaseMs: 5000, turnMs: 700, claimMs: 600, beatMs: 700, graceMs: 500 } })
  }
  try {
    console.log('Alojamiento rotativo (activar, anunciar, elegir carpeta, viaje del mundo, un solo anfitrión, pasar el turno y apagar para todos)')
    const ana = await launch(net, 'Ana', { env: { ...rotEnv, HUMBLECHAT_GS_PICK_DIR: terraA } }); apps.push(ana)
    const beto = await launch(net, 'Beto', { env: { ...rotEnv, HUMBLECHAT_GS_PICK_DIR: terraB } }); apps.push(beto)
    for (const p of apps) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 2, 40000, p.name + ' ve a los 2')
    for (const p of apps) vigilarConfirmaciones(p)
    // Con el panel abierto (lo está en los dos desde que activan/aceptan) la lista no se pinta: «encendido» lo dice la cabecera del panel (.ws.on)
    const corriendo = async () => (await Promise.all(apps.map((p) => count(p, '.ws.on')))).reduce((a, b) => a + b, 0)
    const quien = async () => { for (const p of apps) if (await count(p, '.ws.on')) return p; return null }

    // ── Ana crea el servidor (sin abrirlo a la sala), lo apaga y entra en «Alojamiento» ──
    await openModal(ana)
    await ana.page.locator('[data-srv-new]').click()
    await ana.page.locator('[data-wz-game=terraria]').click()
    await ana.page.locator('[data-wz-folder]').click()
    await ana.page.waitForSelector('[data-srv-create]')
    await ana.page.locator('[data-f=srvName]').fill('Terraria de todos')
    await ana.page.locator('[data-f=srvShare]').uncheck()
    await ana.page.locator('[data-srv-adv] summary').click()
    await ana.page.locator('[data-f=srvPort]').fill(String(base))
    await ana.page.locator('[data-go=srvCreate]').click()
    await waitFor(async () => (await count(ana, '[data-server][data-status=running]')) === 1, 40000, 'el servidor de Ana, encendido')
    await ana.page.locator('[data-srv-stop]').first().click()
    await waitFor(async () => (await count(ana, '[data-server][data-status=stopped]')) === 1, 30000, 'el servidor de Ana, apagado')
    await ana.page.locator('[data-srv-manage]').click()
    if (!(await ana.page.locator('[data-ws-tab=alojamiento]').count())) throw new Error('Terraria lleva la pestaña «Alojamiento»')
    await tab(ana, 'alojamiento')
    await ana.page.waitForSelector('[data-rot-enable]')
    await shot(ana, 'alojamiento-activar.png')

    // ── Activar: la ventana propia, breve; «Ahora no» no cambia nada y deja el botón usable ──
    await ana.page.locator('[data-rot-enable]').click()
    await waitFor(async () => (await dialogosDe(ana)).length === 1, 20000, 'confirmación de activar')
    const d1 = (await dialogosDe(ana))[0]
    if (d1.focus !== 'cancel' || d1.confirm !== 'Activar' || d1.cancel !== 'Ahora no' || !/Terraria de todos/.test(d1.question) || d1.checkbox || d1.warning) throw new Error('la confirmación de activar: ' + JSON.stringify(d1))
    if (d1.points.length > 3 || d1.question.length > 80 || d1.lead.length > 220) throw new Error('la confirmación debe ser breve: ' + JSON.stringify(d1))
    await contestarDialogo(ana, 0, 1)
    await waitFor(async () => !(await ana.page.locator('[data-rot-enable]').isDisabled()), 10000, '«Ahora no» deja el botón usable')
    if ((await count(ana, '[data-rot-state]')) !== 0) throw new Error('rechazar no activa nada')
    await ana.page.locator('[data-rot-enable]').click()
    await waitFor(async () => (await dialogosDe(ana)).length === 2, 20000, 'segunda confirmación de activar')
    await contestarDialogo(ana, 1, 0)
    await ana.page.waitForSelector('[data-rot-state]', { timeout: 20000 })
    ok('Activar el alojamiento: ventana breve y propia, «Ahora no» no cambia nada y, aceptada, el panel pasa a «Ahora mismo»')

    // ── Beto ve el servidor anunciado, elige SU carpeta y acepta: nada pasa sin esa ventana ──
    await openModal(beto)
    await beto.page.waitForSelector('[data-rot-known]', { timeout: 40000 })
    const anuncio = (await beto.page.locator('[data-rot-known]').textContent()) || ''
    if (!/Terraria de todos/.test(anuncio) || !/Ana/.test(anuncio)) throw new Error('el anuncio dice qué servidor y de quién: ' + anuncio)
    if ((await count(beto, '[data-server]')) !== 0) throw new Error('Beto aún no tiene servidor: solo lo ve anunciado')
    await shot(beto, 'alojamiento-anuncio.png')
    await beto.page.locator('[data-rot-join]').first().click()
    await beto.page.waitForSelector('[data-rot-join-box]')
    if ((await beto.page.locator('[data-f=rotFile] option').count()) < 1) throw new Error('se propone el archivo con el que se arranca')
    if ((await beto.page.locator('[data-rot-join-box]').textContent() || '').includes(terraB)) throw new Error('la interfaz no debe ver rutas completas')
    await sleep(600) // que acabe de aparecer (sin esto la captura sale a medio fundir)
    await shot(beto, 'alojamiento-unirse.png')
    await beto.page.locator('[data-go=rotJoin]').click()
    await waitFor(async () => (await dialogosDe(beto)).length === 1, 20000, 'confirmación de poder alojar')
    const d2 = (await dialogosDe(beto))[0]
    if (d2.focus !== 'cancel' || d2.confirm !== 'Poder alojarlo' || d2.cancel !== 'Ahora no' || !/Terraria de todos/.test(d2.question) || d2.checkbox) throw new Error('la confirmación de poder alojar: ' + JSON.stringify(d2))
    if (d2.points.length > 3 || d2.question.length > 80 || d2.lead.length > 260) throw new Error('la confirmación debe ser breve: ' + JSON.stringify(d2))
    if ((await count(beto, '[data-server]')) !== 0) throw new Error('hasta aceptar no se crea nada')
    await contestarDialogo(beto, 0, 0)
    await waitFor(async () => (await count(beto, '[data-server]')) === 1, 20000, 'el servidor aparece en la lista de Beto')
    await waitFor(async () => (await count(beto, '[data-rot-card-line]')) === 1, 10000, 'la tarjeta dice que va por turnos')
    ok('Beto elige su carpeta, acepta en la ventana propia y el servidor aparece en su lista «Por turnos»')

    // ── El mundo viaja de verdad: idéntico, y el programa de Beto no se toca ──
    const mundoBeto = path.join(terraB, 'Worlds', 'Casa.wld')
    await waitFor(async () => fs.existsSync(mundoBeto) && sha(mundoBeto) === sha(path.join(terraA, 'Worlds', 'Casa.wld')), 60000, 'el mundo de Ana llega a la carpeta de Beto')
    if (fs.readFileSync(path.join(terraB, exe), 'utf8') !== programa) throw new Error('el programa del servidor de Beto no se toca')
    await beto.page.locator('[data-srv-manage]').click()
    await tab(beto, 'alojamiento')
    await waitFor(async () => /Al día/.test((await beto.page.locator('[data-rot-copy]').textContent()) || ''), 30000, 'la copia de Beto, al día')
    await shot(beto, 'alojamiento-panel.png')
    ok('el mundo de Ana llega idéntico (sha256) a la carpeta de Beto, sin tocar su programa, y su panel dice «Al día»')

    // ── Desde que lo activa, lo aloja quien está conectado con el mundo (Ana); Beto lo ve y no hay más de un anfitrión ──
    await waitFor(async () => (await count(ana, '.ws.on')) === 1, 60000, 'Ana lo aloja desde que lo activa')
    await waitFor(async () => (await count(ana, '[data-rot-state=mine]')) === 1 && (await count(beto, '[data-rot-state=other]')) === 1, 30000, 'cada uno sabe quién lo aloja')
    if (!/Ana/.test((await beto.page.locator('[data-rot-state]').textContent()) || '')) throw new Error('Beto ve el nombre de quien lo aloja')
    if ((await count(beto, '[data-rot-play]')) !== 0) throw new Error('mientras otro lo aloja no se ofrece «Encender para jugar»')
    if ((await count(beto, '.ws.on')) !== 0) throw new Error('solo puede haber un anfitrión')
    ok('Ana lo aloja desde que lo activa, Beto lo ve en «Lo aloja Ana» y no hay más de un anfitrión')

    // ── Pasar el turno: Beto sigue con lo último que hizo Ana ──
    fs.writeFileSync(path.join(terraA, 'Worlds', 'Ultimo.wld'), 'lo último antes de irme')
    await sleep(2500) // una copia más de quien lo aloja
    await ana.page.locator('[data-rot-pass]').click()
    await waitFor(async () => (await count(beto, '.ws.on')) === 1, 90000, 'Beto lo enciende al pasar el turno')
    await waitFor(async () => (await count(ana, '.ws.on')) === 0, 30000, 'Ana lo apaga')
    const ultimo = path.join(terraB, 'Worlds', 'Ultimo.wld')
    if (!fs.existsSync(ultimo) || fs.readFileSync(ultimo, 'utf8') !== 'lo último antes de irme') throw new Error('el siguiente arranca con lo último que hizo el anterior')
    await waitFor(async () => (await count(beto, '[data-rot-state=mine]')) === 1 && (await count(ana, '[data-rot-state=other]')) === 1, 30000, 'los papeles se invierten en las dos pantallas')
    if ((await corriendo()) !== 1) throw new Error('sigue habiendo un solo anfitrión')
    await shot(beto, 'alojamiento-anfitrion.png')
    ok('al pasar el turno enciende Beto con lo último que hizo Ana, las pantallas cambian de papel y sigue habiendo un solo anfitrión')

    // ── Apagar para todos: nadie lo aloja hasta que alguien lo pida ──
    await tab(beto, 'alojamiento')
    await beto.page.locator('[data-rot-off]').click()
    await waitFor(async () => (await corriendo()) === 0, 60000, 'apagado para todos')
    await waitFor(async () => (await count(ana, '[data-rot-state=free]')) === 1 && (await count(beto, '[data-rot-state=free]')) === 1, 30000, 'sin anfitrión en las dos pantallas')
    await sleep(3000)
    if ((await corriendo()) !== 0) throw new Error('apagado para todos: nadie lo enciende solo')
    if (!/apagado para todos/.test((await ana.page.locator('[data-rot-line]').textContent()) || '')) throw new Error('la frase dice que está apagado para todos')
    await shot(ana, 'alojamiento-apagado.png')
    ok('«Apagar para todos»: queda sin anfitrión en las dos pantallas y nadie lo enciende solo')

    // ── Quien quiere jugar lo pide («Encender para jugar») y lo enciende UNO solo ──
    await waitFor(async () => (await count(ana, '[data-rot-play]')) === 1, 20000, 'Ana puede pedir el turno')
    await ana.page.locator('[data-rot-play]').click()
    await waitFor(async () => (await corriendo()) === 1, 60000, 'un anfitrión tras pedirlo')
    await sleep(2500)
    if ((await corriendo()) !== 1) throw new Error('solo puede haber un anfitrión')
    const h1 = await quien()
    const o1 = apps.find((q) => q !== h1)
    await waitFor(async () => (await count(h1, '[data-rot-state=mine]')) === 1 && (await count(o1, '[data-rot-state=other]')) === 1, 30000, 'cada uno sabe quién lo aloja')
    ok('al pedir jugar tras apagarlo, lo enciende un solo equipo (' + h1.name + ') y el otro lo ve en «Lo aloja ' + h1.name + '»')
  } catch (e) {
    await capturarFallo('e2e2-alojamiento')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
    fs.rmSync(terraA, { recursive: true, force: true }); fs.rmSync(terraB, { recursive: true, force: true })
  }
}

/** Recuperar la cuenta con amigos: Ana reparte, «pierde» su equipo y un equipo nuevo la recupera con la ayuda de dos amigos (la ventana de confirmación de verdad). */
async function recuperacion() {
  const net = await startNet()
  const apps = []
  const nativeDialog = async (p) => vigilarConfirmaciones(p)
  const dialogs = dialogosDe
  const answer = contestarDialogo
  const toasts = (p) => p.page.locator('.toast').allTextContents()
  const ajustesCuenta = async (p) => {
    await p.page.locator('.up-btns .icon-btn').last().click()
    await p.page.locator('.st-item', { hasText: 'Mi cuenta' }).click()
    await p.page.locator('[data-recovery-box]').waitFor()
  }
  // elegir amigos a mano vive en «Avanzado»
  const abrirAvanzado = async (p) => {
    await ajustesCuenta(p)
    await p.page.locator('[data-rec-adv] summary').click()
    await p.page.locator('[data-rec-open]').click()
    await p.page.waitForSelector('[data-recovery-modal]')
  }
  const rec = (p) => vault.readJson(path.join(p.profile, 'data', 'recovery.json'), 'recovery') || { custody: [], owner: null }
  try {
    console.log('Recuperar la cuenta con ayuda de amigos (reparto, equipo nuevo, confirmación y cuenta recuperada)')
    // plazos cortos para el planificador automático (en la vida real: un rato conectados y un turno por minuto)
    const auto = { HUMBLECHAT_RECOVERY_AUTO: 'on', HUMBLECHAT_RECOVERY_AUTO_MS: JSON.stringify({ TICK_MS: 500, SETTLE_MS: 1500, GAP_MS: 1000 }) }
    for (const name of ['Ana', 'Beto', 'Carla', 'Dani']) apps.push(await launch(net, name, { env: auto }))
    const [ana, beto, carla, dani] = apps
    for (const p of apps) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 4, 60000, p.name + ' ve a los 4')
    const idAna = require('../src/core/identity').loadIdentity(path.join(ana.profile, 'data'), vault).id
    const seedAna = vault.readJson(path.join(ana.profile, 'data', 'identity.json'), 'identity').seed

    // ── Sin que nadie haga nada: la cuenta de Ana se reparte sola y los amigos guardan su parte sin preguntar ──
    await waitFor(async () => (await toasts(ana)).some((t) => /ya se puede recuperar con ayuda de tus amigos/.test(t)), 60000, 'aviso de que está lista (sola)')
    // (puede prepararse primero con los dos amigos que se asientan antes y ampliarse a tres: hasta que el reparto nuevo está completo, se conserva el anterior)
    await waitFor(async () => { const r = rec(ana); return r.owner && r.owner.n === 3 && r.owner.custodians.every((c) => c.st === 'ok') && !r.old }, 90000, 'reparto estable entre los 3 amigos')
    const auto0 = rec(ana).owner
    const avisosAmigos = []
    for (const p of [beto, carla, dani]) {
      await waitFor(async () => { avisosAmigos.push(...(await toasts(p))); const c = rec(p).custody.filter((x) => x.owner === idAna); return c.length === 1 && c[0].set === auto0.set }, 30000, p.name + ' solo guarda el reparto vigente')
      if ((await count(p, '[data-rec-offer]')) !== 0) throw new Error(p.name + ' no debería haber tenido que contestar nada')
    }
    // «A ciegas»: quien guarda una parte no se entera (ni aviso, ni número a la vista) hasta que le toca ayudar
    if (avisosAmigos.some((t) => /guardas|parte de la recuperación/i.test(t))) throw new Error('a los amigos no se les debe avisar de que guardan una parte: ' + JSON.stringify(avisosAmigos))
    await ajustesCuenta(beto)
    if (await beto.page.locator('[data-rec-mine]').isVisible()) throw new Error('Beto no debe ver a la vista cuántas partes guarda (solo dentro de «Avanzado»)')
    await beto.page.keyboard.press('Escape')
    if (auto0.manual || auto0.t !== 2) throw new Error('el reparto automático debe ser de 3 amigos y bastan 2: ' + JSON.stringify({ n: auto0.n, t: auto0.t, manual: auto0.manual }))
    ok('sin pulsar nada: la cuenta de Ana se reparte sola entre sus 3 amigos conectados, que guardan su parte sin preguntar (bastan 2)')
    await ajustesCuenta(ana)
    await waitFor(async () => /Tu cuenta está protegida[\s\S]*3 amigos guardan una parte/.test((await ana.page.locator('[data-rec-status]').textContent()) || ''), 15000, 'Ajustes dice que está protegida')
    for (const k of ['recoveryAuto', 'recoveryKeep']) if ((await ana.page.locator(`[data-rec-switch="${k}"]`).getAttribute('aria-checked')) !== 'true') throw new Error(k + ' debería venir activado')
    if (await ana.page.locator('[data-rec-adv]').evaluate((d) => d.open)) throw new Error('«Avanzado» debe venir cerrado')
    ok('Ajustes → Mi cuenta dice «Protegida», con los dos interruptores activados y lo manual escondido en «Avanzado»')
    await ana.page.keyboard.press('Escape')
    for (const [p, nombre] of [[beto, 'Beto'], [carla, 'Carla'], [dani, 'Dani']]) {
      const raw = fs.readFileSync(path.join(p.profile, 'data', 'recovery.json'), 'latin1')
      if (/"share"|"blob"/.test(raw)) throw new Error(nombre + ' guarda su parte en claro')
    }
    ok('lo que guarda cada amigo queda cifrado en su disco (no se lee ni la parte ni la copia)')

    // ── «Avanzado»: elegir a los amigos a mano (uno de ellos prefiere que se le pregunte) ──
    // Los cuatro llevan el planificador automático con plazos cortos: hasta que el reparto de cada uno está completo (y sin el anterior) sigue habiendo
    // peticiones nuevas entre ellos, y a Dani, que está a punto de dejar de guardar solo, le llegaría alguna que no es la de Ana (en CI, más lenta, a veces coincidía).
    for (const p of [beto, carla, dani]) await waitFor(async () => { const r = rec(p).owner; return !!r && r.n === 3 && r.custodians.every((c) => c.st === 'ok') && !r.old }, 90000, p.name + ' también tiene su reparto estable')
    await ajustesCuenta(dani)
    await dani.page.locator('[data-rec-switch="recoveryKeep"]').click()
    await waitFor(async () => (await dani.page.locator('[data-rec-switch="recoveryKeep"]').getAttribute('aria-checked')) === 'false', 10000, 'Dani apaga «guardar sola»')
    await dani.page.keyboard.press('Escape')
    await abrirAvanzado(ana)
    await ana.page.locator('[data-rec-redo]').click()
    for (const n of ['Beto', 'Carla', 'Dani']) await ana.page.locator('[data-rec-friend]', { hasText: n }).click()
    await ana.page.locator('[data-rec-go]').click()
    const deAna = dani.page.locator('[data-rec-offer]', { hasText: 'Ana quiere que guardes una parte' }) // la petición debe decir de quién es
    try { await waitFor(async () => (await deAna.count()) === 1, 30000, 'Dani, que prefiere que le pregunten, recibe la petición de Ana') } catch (e) { throw new Error(e.message + ' · peticiones que ve Dani: ' + JSON.stringify(await dani.page.locator('[data-rec-offer]').allTextContents())) }
    await deAna.locator('[data-rec-accept]').click()
    await waitFor(async () => (await count(ana, '[data-rec-custodian]')) === 3 && /guarda su parte/.test(await ana.page.locator('[data-recovery-modal]').textContent()) && !/esperando a que acepte/.test(await ana.page.locator('[data-recovery-modal]').textContent()), 30000, 'los tres guardan su parte')
    const man = rec(ana).owner
    if (!man.manual) throw new Error('lo que se elige a mano queda marcado para que el planificador no lo toque')
    for (const p of [beto, carla, dani]) await waitFor(async () => rec(p).custody.filter((x) => x.owner === idAna).length === 1 && rec(p).custody.find((x) => x.owner === idAna).set === man.set, 20000, p.name + ' solo guarda el reparto nuevo')
    ok('en «Avanzado» se eligen amigos a mano: quien lo tiene apagado recibe la petición y la acepta; el reparto anterior se retira y queda como «manual»')
    await ana.page.keyboard.press('Escape')
    await waitFor(async () => (await rec(ana).owner?.custodians.every((c) => c.st === 'ok')), 15000, 'listo')

    // ── Ana «pierde» su equipo ──
    await ana.app.close(); apps.splice(apps.indexOf(ana), 1)
    for (const p of [beto, carla]) await waitFor(async () => (await count(p, '.member:not(.offline)')) === 3, 40000, p.name + ' ve que Ana se fue')
    await nativeDialog(beto); await nativeDialog(carla)

    // ── Un equipo nuevo, sin sala, pide recuperar ──
    const nuevo = await launch(net, 'Nuevo', { noKey: true, ready: '.setup', env: { HUMBLECHAT_VAULT_KEY: crypto.randomBytes(32).toString('hex') } }); apps.push(nuevo)
    const identidadAntes = fs.readFileSync(path.join(nuevo.profile, 'data', 'identity.json')) // la que trae el equipo de pruebas: no debe cambiar hasta confirmar
    await nuevo.page.click('#recover')
    await waitFor(async () => /^([A-Z2-9]{5}-){11}[A-Z2-9]{3}$/.test(((await nuevo.page.textContent('#reccode')) || '').trim()), 60000, 'el equipo nuevo enseña su código')
    const codigo = (await nuevo.page.textContent('#reccode')).trim()
    ok('el equipo nuevo, sin cuenta ni sala, enseña un código de recuperación de 58 caracteres')

    // ── Un código mal copiado no llega ni a preguntar ──
    await beto.page.locator('.sb-header').click()
    await beto.page.locator('.ctx-item', { hasText: 'Ayudar a un amigo a recuperar su cuenta' }).click()
    await beto.page.waitForSelector('[data-rec-code]')
    await beto.page.locator('[data-rec-who]', { hasText: 'Ana' }).click() // Beto guarda partes de varias personas: elige a quién ayuda
    await beto.page.fill('[data-rec-code]', codigo.slice(0, 12) + (codigo[12] === 'A' ? 'B' : 'A') + codigo.slice(13))
    await waitFor(async () => /no es correcto/.test(await beto.page.locator('.setup-error').textContent()), 15000, 'código mal copiado')
    if ((await dialogs(beto)).length) throw new Error('un código mal copiado no debe abrir ningún diálogo')
    ok('Beto llega desde el menú de la sala; un carácter mal copiado en el código se detecta antes de conectar y no abre ningún diálogo')

    // ── Beto ayuda: pegar el código basta; la confirmación cancela por defecto ──
    await beto.page.fill('[data-rec-code]', codigo) // se envía solo al estar completo
    await waitFor(async () => (await dialogs(beto)).length === 1, 15000, 'confirmación en Beto')
    const d = (await dialogs(beto))[0]
    if (d.focus !== 'cancel' || d.confirm !== 'Entregar mi parte' || d.cancel !== 'Cancelar' || d.checkbox || d.okDisabled) throw new Error('la confirmación debe tener el foco en cancelar y no pedir casilla: ' + JSON.stringify(d))
    if (!d.details.some((x) => /Código de la persona: [0-9a-f]{8}/.test(x))) throw new Error('la confirmación debe enseñar el código corto de la persona: ' + JSON.stringify(d.details))
    if (!/Ana/.test(d.question) || !d.points.some((x) => /te lo ha pedido a ti/.test(x)) || !d.details.some((x) => /dirección IP/.test(x)) || !d.points.some((x) => /Se avisará en la sala/.test(x))) throw new Error('la confirmación debe explicar cuándo entregar, la IP y el aviso:\n' + JSON.stringify(d))
    if (d.points.length > 3 || d.lead.length > 200) throw new Error('la confirmación debe ser breve: ' + JSON.stringify(d))
    await answer(beto, 0, 1) // «Cancelar»
    await waitFor(async () => /No has confirmado/.test(await beto.page.locator('.setup-error').textContent()), 15000, 'cancelar no entrega')
    const prog = await nuevo.page.textContent('#recprogress')
    if (/Han ayudado/.test(prog)) throw new Error('cancelando no debe haber llegado nada al equipo nuevo: ' + prog)
    ok('al pegar el código se abre sola la confirmación (foco en «Cancelar», sin casillas); «Cancelar» no entrega nada')
    await beto.page.locator('[data-rec-send]').click()
    await waitFor(async () => (await dialogs(beto)).length === 2, 15000, 'segundo diálogo')
    await answer(beto, 1, 0) // «Entregar mi parte»
    await waitFor(async () => /Han ayudado 1 \(Beto\)/.test(await nuevo.page.textContent('#recprogress')), 30000, 'el equipo nuevo recibe la parte de Beto')
    ok('con «Entregar mi parte» Beto entrega su parte y el equipo nuevo lo cuenta (1 de 2)')
    // el aviso en la sala lo ven los demás
    await waitFor(async () => (await carla.page.locator('.msg').allTextContents()).some((t) => /Beto está ayudando a Ana a recuperar su cuenta/.test(t)), 20000, 'aviso en la sala')
    ok('antes de entregar, la sala recibe un aviso («Beto está ayudando a Ana…»): si Ana no lo pidió, lo ve')

    // ── Carla ayuda: el equipo nuevo abre la cuenta ──
    await abrirAvanzado(carla) // (también se llega desde Ajustes)
    await carla.page.locator('[data-rec-item]', { hasText: 'Ana' }).locator('[data-rec-help]').click()
    await carla.page.fill('[data-rec-code]', codigo)
    await waitFor(async () => (await dialogs(carla)).length === 1, 15000, 'confirmación en Carla')
    await answer(carla, 0, 0)
    // La cuenta se abre, pero NO se pone en el equipo nuevo hasta que la persona confirma que es la suya
    await nuevo.page.waitForSelector('#recyes', { state: 'visible', timeout: 90000 })
    const quien = await nuevo.page.textContent('#recwho')
    if (!/«Ana»/.test(quien) || !/1 sala/.test(quien)) throw new Error('debe decir de quién es la cuenta y cuántas salas trae: ' + quien)
    if (!fs.readFileSync(path.join(nuevo.profile, 'data', 'identity.json')).equals(identidadAntes)) throw new Error('antes de confirmar no debe haberse tocado la identidad del equipo nuevo')
    ok('antes de poner la cuenta en el equipo nuevo se pregunta «¿es la tuya?» con el nombre y las salas, y todavía no se ha escrito nada')
    await nuevo.page.click('#recyes')
    await nuevo.page.waitForSelector('.sb-header', { timeout: 90000 })
    ok('con la parte de Carla el equipo nuevo reconstruye la clave, abre la copia y la bienvenida se convierte en la sala de siempre')
    const yo = await nuevo.page.evaluate(() => window.humble.init().then((i) => ({ id: i.me.id, name: i.me.name })))
    if (yo.id !== idAna || yo.name !== 'Ana') throw new Error(`debería ser Ana: ${JSON.stringify(yo)}`)
    ok('la identidad recuperada es la misma que la de Ana (mismo ID y nombre): los demás la ven como la misma persona')
    const sealed = fs.readFileSync(path.join(nuevo.profile, 'data', 'identity.json'))
    if (sealed.includes(Buffer.from('seed')) || sealed.includes(Buffer.from(seedAna))) throw new Error('la identidad recuperada debe quedar cifrada con la clave de ESTE equipo')
    ok('en el equipo nuevo la cuenta queda cifrada con SU clave de disco')
    await waitFor(async () => (await count(beto, '.member:not(.offline)')) === 4, 60000, 'Beto ve a Ana de nuevo (en el equipo nuevo)')
    ok('Beto ve a Ana otra vez en línea, ahora desde el equipo nuevo')
  } catch (e) {
    await capturarFallo('e2e2-recuperacion')
    throw e
  } finally {
    for (const q of apps.splice(0)) await q.app.close().catch(() => {})
    await net.testnet.destroy().catch(() => {})
  }
}

;(async () => {
  if (run('contenido')) await content()
  if (run('sistema')) await sistema()
  if (run('tunel')) await tunel()
  if (run('salas')) await salas()
  if (run('gobierno')) await gobierno()
  if (run('cifrado')) await cifrado()
  if (run('envio')) await envio()
  if (run('copia')) await copia()
  if (run('calidad')) await calidad()
  if (run('control')) await control()
  if (run('puertos')) await puertos()
  if (run('servidores')) await servidores()
  if (run('alojamiento')) await alojamiento()
  if (run('recuperacion')) await recuperacion()
  if (run('exportar')) await exportar()
  if (run('afk')) await afk()
  if (run('utilidades')) await utilidades()
  if (run('superposicion')) await superposicion()
  if (run('musica')) await musica('embed')
  if (run('musica-watch')) await musica('watch')
  console.log(`\n${passed} comprobaciones OK`)
  process.exit(0)
})().catch((e) => { console.error('\n✘', e); process.exit(1) })
