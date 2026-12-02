'use strict'
// Dobles de Electron y del nodo para probar el cableado del control remoto (src/main/rcmain.js) sin abrir ventanas.
/** Electron de mentira con lo justo que usa rcmain.js. `opts.shortcut` = lo que contesta globalShortcut.register; `opts.displays` = pantallas. */
function fakeElectron(opts = {}) {
  const log = { dialogs: [], banners: [], shortcuts: new Map(), alwaysOnTop: [] }
  class BrowserWindow {
    constructor(o) { this.o = o; this.dead = false; this.visible = false; log.banners.push(this); this.webContents = { setWindowOpenHandler() {}, on() {} } }
    setAlwaysOnTop(...a) { log.alwaysOnTop.push(a) } setMenuBarVisibility() {} on() {}
    async loadURL(u) { this.url = u }
    showInactive() { this.visible = true }
    getBounds() { return { x: this.o.x, y: this.o.y, width: this.o.width, height: this.o.height } }
    isDestroyed() { return this.dead } isVisible() { return this.visible } isMinimized() { return false }
    destroy() { this.dead = true; this.visible = false }
  }
  const displays = opts.displays || [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0 }]
  const electron = {
    BrowserWindow,
    dialog: { showMessageBox: (_p, o) => new Promise((resolve) => { log.dialogs.push({ opts: o, resolve }); o.signal?.addEventListener('abort', () => resolve({ response: 1 })) }) },
    globalShortcut: {
      register: (a, fn) => { if (opts.shortcut === false) return false; log.shortcuts.set(a, fn); return true },
      isRegistered: (a) => log.shortcuts.has(a), unregister: (a) => { log.shortcuts.delete(a) }, unregisterAll() {}
    },
    screen: { getAllDisplays: () => displays, dipToScreenPoint: (p) => ({ x: p.x, y: p.y }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    ipcMain: { on() {}, handle() {} },
    Notification: class { static isSupported() { return false } },
    clipboard: { text: '', readText() { return Promise.resolve(this.text) }, writeText(t) { this.text = t; return Promise.resolve() } }
  }
  return { electron, log }
}

/** Un nodo de mentira: quién está conectado, en qué llamada y qué se manda. */
function fakeNode(peerId, { name = 'Ana', ch = 'voz-general' } = {}) {
  const sent = []
  const node = {
    voice: { ch }, sent,
    store: { names: new Map([[peerId, { name }]]) },
    peers: new Map([[peerId, { id: peerId, name, voice: { ch } }]]),
    members: () => [{ id: peerId, name }],
    rcSend: (to, m) => { if (!node.peers.has(to)) return false; sent.push(m); return true }
  }
  return node
}
module.exports = { fakeElectron, fakeNode }
