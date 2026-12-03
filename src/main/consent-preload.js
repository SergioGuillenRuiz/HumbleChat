'use strict'
// Puente MÍNIMO de la ventana de confirmación: recibir lo que hay que enseñar y contestar sí o no. Nada más.
const { contextBridge, ipcRenderer } = require('electron')
let sid = null
contextBridge.exposeInMainWorld('consent', {
  onSpec: (cb) => { ipcRenderer.once('consent:spec', (_e, m) => { sid = m && m.sid; cb(m && m.spec) }) },
  answer: (ok, checked) => ipcRenderer.send('consent:answer', { sid, ok: ok === true, checked: checked === true }),
  size: (h) => ipcRenderer.send('consent:size', { sid, h: Number(h) })
})
