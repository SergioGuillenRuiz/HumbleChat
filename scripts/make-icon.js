// Regenera build/icon.png y src/assets/icon.png desde un SVG (usa el Chromium de Playwright).
const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b1c24"/><stop offset="1" stop-color="#07070a"/></linearGradient>
    <radialGradient id="glow" cx="0.78" cy="0.2" r="0.7"><stop offset="0" stop-color="#5865f2" stop-opacity="0.55"/><stop offset="1" stop-color="#5865f2" stop-opacity="0"/></radialGradient>
    <linearGradient id="link" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#7983ff"/><stop offset="1" stop-color="#b8beff"/></linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <rect width="512" height="512" rx="112" fill="url(#glow)"/>
  <rect x="3" y="3" width="506" height="506" rx="109" fill="none" stroke="#ffffff" stroke-opacity="0.08" stroke-width="3"/>
  <!-- burbuja: anillo con su cola abajo a la izquierda -->
  <circle cx="264" cy="232" r="142" fill="none" stroke="#fff" stroke-width="42"/>
  <path d="M160 330 Q132 372 112 408 Q176 396 232 366 Z" fill="#fff" stroke="#fff" stroke-width="16" stroke-linejoin="round"/>
  <!-- conexión P2P: una línea con dos nodos dentro de la burbuja -->
  <path d="M220 280 L308 184" stroke="url(#link)" stroke-width="26" stroke-linecap="round" fill="none"/>
  <circle cx="216" cy="285" r="27" fill="#fff"/>
  <circle cx="312" cy="180" r="27" fill="#fff"/>
</svg>`

;(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath: process.env.CHROMIUM_PATH || undefined })
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } })
  await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`)
  const buf = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: 512, height: 512 } })
  for (const out of ['build/icon.png', 'src/assets/icon.png']) {
    fs.mkdirSync(path.dirname(path.join(__dirname, '..', out)), { recursive: true })
    fs.writeFileSync(path.join(__dirname, '..', out), buf)
  }
  // Insignia de «mensajes sin leer» (superposición del icono en la barra de tareas de Windows).
  const dot = await browser.newPage({ viewport: { width: 32, height: 32 } })
  await dot.setContent('<body style="margin:0;background:transparent"><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="14" fill="#ed4245" stroke="#fff" stroke-width="2"/></svg></body>')
  fs.writeFileSync(path.join(__dirname, '..', 'src/assets/badge.png'), await dot.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: 32, height: 32 } }))
  await browser.close()
  console.log('icono generado')
})()
