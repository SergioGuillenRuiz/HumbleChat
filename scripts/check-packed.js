'use strict'
// Comprueba, con la aplicación EMPAQUETADA, que las dependencias nativas del control remoto están dentro y cargan:
//   ELECTRON_RUN_AS_NODE=1 <ejecutable> scripts/check-packed.js
// (Windows: koffi con su binario desempaquetado y el tamaño de INPUT; Linux: el cliente X11 puro-JS.) Sale con 1 si algo falta.
const path = require('path')
const res = process.resourcesPath || path.join(path.dirname(process.execPath), 'resources')
const dentro = (m) => require(path.join(res, 'app.asar', 'node_modules', m))
const falla = (m) => { console.error('FALLA: ' + m); process.exit(1) }
try {
  if (process.platform === 'win32') {
    const koffi = dentro('koffi')
    if (typeof koffi.load !== 'function') falla('koffi no carga')
    const user32 = koffi.load('user32.dll')
    if (typeof user32.func !== 'function') falla('koffi no abre user32.dll')
    console.log('koffi', koffi.version || '', 'OK')
  } else {
    const x11 = dentro('x11')
    if (typeof x11.createClient !== 'function') falla('x11 no exporta createClient')
    console.log('x11 OK')
  }
  const inj = require(path.join(res, 'app.asar', 'src', 'main', 'inject', 'index.js'))
  if (typeof inj.probe !== 'function') falla('el inyector no exporta probe')
  console.log('inyector OK')
} catch (e) { falla(e && e.stack || e) }
