'use strict'
// Un «xdg-desktop-portal» de mentira para probar el control remoto de Wayland sin escritorio: implementa, sobre un bus de sesión REAL, lo
// que usa el inyector (RemoteDesktop, ScreenCast, Request, Session) con el comportamiento que se le pida. Está hecho con dbus-next
// (otra implementación de D-Bus, solo de desarrollo): así el cliente propio no se prueba contra sí mismo.
const { spawn } = require('child_process')
const nx = require('dbus-next')

const PATH = '/org/freedesktop/portal/desktop'
const esc = (name) => name.slice(1).replace(/\./g, '_')
const unv = (x) => (x instanceof nx.Variant ? unv(x.value) : Array.isArray(x) ? x.map(unv) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, unv(v)])) : x)

/** Arranca un dbus-daemon de sesión y devuelve su dirección. */
async function startDaemon() {
  const daemon = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const address = await new Promise((resolve, reject) => {
    let s = ''
    daemon.stdout.on('data', (c) => { s += c; const nl = s.indexOf('\n'); if (nl >= 0) resolve(s.slice(0, nl).trim()) })
    daemon.once('error', reject)
    setTimeout(() => reject(new Error('dbus-daemon no arrancó')), 8000)
  })
  return { daemon, address }
}

/**
 * @param {string} address bus de sesión
 * @param {object} [behavior] decide: 'approve'|'deny'|'error'|'hang'; delay (ms); devices; sources; size; position; streamId; streams (a mano);
 *   badSession (devuelve una sesión ajena); failNotify (nombre de método que falla); noRemoteDesktop (la interfaz no existe)
 */
async function startFakePortal(address, behavior = {}) {
  const bus = nx.sessionBus({ busAddress: address })
  const f = { bus, log: [], sessions: new Map(), behavior: { decide: 'approve', delay: 0, devices: 3, sources: 1, size: [1920, 1080], position: [0, 0], streamId: 77, ...behavior } }
  const send = (m) => { if (!f.stopped) { try { bus.send(m) } catch { /* el cliente o el bus ya no están */ } } }
  const signal = (dest, path, iface, member, sig, body) => { const m = nx.Message.newSignal(path, iface, member, sig, body); m.destination = dest; send(m) }
  const respond = (sender, reqPath, code, results) => setImmediate(() => { try { signal(sender, reqPath, 'org.freedesktop.portal.Request', 'Response', 'ua{sv}', [code, results]) } catch { /* resultado mal formado a propósito */ } })
  const err = (msg, name, text) => send(nx.Message.newError(msg, name, text || name))

  bus.addMethodHandler((msg) => {
    const b = f.behavior
    const [ifc, mem, sender] = [msg.interface, msg.member, msg.sender]
    const args = unv(msg.body)
    if (ifc === 'org.freedesktop.DBus.Properties' && mem === 'Get') {
      const [iface, prop] = args
      if (b.noRemoteDesktop && iface === 'org.freedesktop.portal.RemoteDesktop') { err(msg, 'org.freedesktop.DBus.Error.UnknownInterface', 'sin RemoteDesktop'); return true }
      const v = iface === 'org.freedesktop.portal.RemoteDesktop' && prop === 'AvailableDeviceTypes' ? ['u', b.devices]
        : iface === 'org.freedesktop.portal.ScreenCast' && prop === 'AvailableSourceTypes' ? ['u', b.sources]
          : prop === 'version' ? ['u', 2] : null
      if (!v) { err(msg, 'org.freedesktop.DBus.Error.UnknownProperty', prop); return true }
      send(nx.Message.newMethodReturn(msg, 'v', [new nx.Variant(...v)])); return true
    }
    const portalCall = ifc === 'org.freedesktop.portal.RemoteDesktop' || ifc === 'org.freedesktop.portal.ScreenCast'
    if (portalCall && ['CreateSession', 'SelectDevices', 'SelectSources', 'Start'].includes(mem)) {
      const opts = mem === 'CreateSession' ? args[0] : mem === 'Start' ? args[2] : args[1]
      const token = opts.handle_token
      const reqPath = `${PATH}/request/${esc(sender)}/${token}`
      f.log.push({ member: mem, iface: ifc, args, sender, reqPath })
      send(nx.Message.newMethodReturn(msg, 'o', [reqPath]))
      if (mem === 'CreateSession') {
        const sessPath = b.badSession ? '/org/otro/lugar' : `${PATH}/session/${esc(sender)}/${opts.session_handle_token}`
        f.sessions.set(sessPath, { sender, open: true })
        respond(sender, reqPath, 0, { session_handle: new nx.Variant('s', sessPath) })
      } else if (mem === 'Start') {
        if (b.decide === 'hang') return true
        const decide = () => {
          if (b.decide === 'deny') return respond(sender, reqPath, 1, {})
          if (b.decide === 'error') return respond(sender, reqPath, 2, {})
          const streams = b.streams || [[b.streamId, { size: new nx.Variant('(ii)', b.size), position: new nx.Variant('(ii)', b.position), source_type: new nx.Variant('u', 1) }]]
          respond(sender, reqPath, 0, { devices: new nx.Variant('u', b.devices), streams: new nx.Variant('a(ua{sv})', streams) })
        }
        b.delay ? setTimeout(decide, b.delay) : decide()
      } else respond(sender, reqPath, 0, {})
      return true
    }
    if (ifc === 'org.freedesktop.portal.RemoteDesktop' && mem.startsWith('Notify')) {
      f.log.push({ member: mem, args })
      if (b.failNotify === mem) err(msg, 'org.freedesktop.portal.Error.Failed', 'a propósito')
      else send(nx.Message.newMethodReturn(msg))
      return true
    }
    if (ifc === 'org.freedesktop.portal.Session' && mem === 'Close') {
      f.log.push({ member: 'Session.Close', path: msg.path })
      const s = f.sessions.get(msg.path); if (s) s.open = false
      send(nx.Message.newMethodReturn(msg)); return true
    }
    return false
  })
  await bus.requestName('org.freedesktop.portal.Desktop', 0)

  /** El sistema cierra la sesión (la persona pulsa «detener» en su indicador de pantalla compartida). */
  f.closeFromSystem = (sessPath) => { const s = [...f.sessions.entries()].find(([p]) => !sessPath || p === sessPath); if (s) signal(s[1].sender, s[0], 'org.freedesktop.portal.Session', 'Closed', 'a{sv}', [{}]) }
  f.calls = (member) => f.log.filter((l) => l.member === member)
  f.stop = () => { f.stopped = true; try { bus.disconnect() } catch {} }
  return f
}

/** Un servicio de notificaciones de mentira (org.freedesktop.Notifications): apunta las llamadas y deja disparar «ActionInvoked». */
async function startFakeNotifications(address) {
  const bus = nx.sessionBus({ busAddress: address })
  const f = { bus, notifies: [], closes: [], nextId: 41 }
  bus.addMethodHandler((msg) => {
    if (msg.interface !== 'org.freedesktop.Notifications') return false
    if (msg.member === 'Notify') {
      f.notifies.push(unv(msg.body))
      bus.send(nx.Message.newMethodReturn(msg, 'u', [++f.nextId]))
      return true
    }
    if (msg.member === 'CloseNotification') { f.closes.push(unv(msg.body)[0]); bus.send(nx.Message.newMethodReturn(msg)); return true }
    return false
  })
  await bus.requestName('org.freedesktop.Notifications', 0)
  f.action = (id, key) => { try { bus.send(nx.Message.newSignal('/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'ActionInvoked', 'us', [id, key])) } catch {} }
  f.stop = () => { try { bus.disconnect() } catch {} }
  return f
}

module.exports = { startDaemon, startFakePortal, startFakeNotifications, PATH }
