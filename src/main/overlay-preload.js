'use strict'
// Puente MÍNIMO de la superposición: lo único que puede hacer su página es RECIBIR las filas que se le mandan.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('overlay', { onData: (cb) => { if (typeof cb === 'function') ipcRenderer.on('overlay:data', (_e, d) => { try { cb(d) } catch {} }) } })
