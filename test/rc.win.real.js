'use strict'
// Control remoto — el inyector de Windows CONTRA WINDOWS DE VERDAD (SendInput y SetCursorPos). Solo se ejecuta en win32 (el CI de
// windows-latest); en cualquier otro sistema no hace nada. Mueve el puntero y pulsa teclas inofensivas (Mayús) en la sesión del
// ejecutor, y deja el puntero donde estaba.
const test = require('node:test')
const assert = require('node:assert/strict')
if (process.platform !== 'win32') { console.log('rc.win.real: solo Windows; se omite'); process.exit(0) }
const P = require('../src/core/rcproto')
const { Win32Injector } = require('../src/main/inject/win32')

test('el inyector real de Windows mueve el puntero a donde se le pide y se puede leer', async () => {
  const inj = new Win32Injector()
  await inj.init()
  try {
    const start = await inj.cursor()
    for (const [x, y] of [[100, 120], [400, 300], [10, 10]]) {
      inj.moveTo(x, y)
      assert.deepEqual(await inj.cursor(), { x, y })
    }
    inj.moveTo(start.x, start.y)
    assert.deepEqual(await inj.cursor(), start, 'el puntero vuelve a su sitio')
  } finally { inj.close() }
})

test('botones, rueda y teclas se aceptan sin error (Windows no rechaza la entrada)', async () => {
  const inj = new Win32Injector()
  await inj.init()
  try {
    const start = await inj.cursor()
    inj.moveTo(5, 5) // una esquina del escritorio, lejos de nada importante
    inj.wheel(0, 1); inj.wheel(0, -1); inj.wheel(1, 0); inj.wheel(-1, 0)
    inj.key(P.KEYS.ShiftLeft, true); inj.key(P.KEYS.ShiftLeft, false)
    inj.key(P.KEYS.ControlRight, true); inj.key(P.KEYS.ControlRight, false) // extendida
    inj.key(P.KEYS.F13 || P.KEYS.F12, true); inj.key(P.KEYS.F12, false)
    inj.button(2, true); inj.button(2, false)
    inj.moveTo(start.x, start.y)
  } finally { inj.close() }
})

test('cada sesión inicia y cierra su propio inyector sin dejar nada a medias', async () => {
  for (let i = 0; i < 3; i++) { const inj = new Win32Injector(); await inj.init(); inj.close(); assert.throws(() => inj.moveTo(1, 1)) }
})

test('blocked() con las llamadas reales a user32, kernel32 y advapi32: se ejecuta sin lanzar y devuelve null, «elevated» o «secure»', async () => {
  const inj = new Win32Injector()
  await inj.init()
  try {
    for (let i = 0; i < 3; i++) assert.ok([null, 'elevated', 'secure'].includes(inj.blocked()))
  } finally { inj.close() }
})
