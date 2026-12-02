'use strict'
// Puente MÍNIMO del aviso de control remoto: lo único que puede hacer la página es pedir que se detenga.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('rcBanner', { stop: () => ipcRenderer.send('rc:banner-stop') })
