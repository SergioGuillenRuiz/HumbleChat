'use strict'
// Preferencias de la aplicación (no de la sala): se guardan en settings.json dentro de los datos del usuario.
const fs = require('fs')
const path = require('path')

const DEFAULTS = {
  tray: true, // al cerrar la ventana, seguir en la bandeja (si el sistema tiene bandeja)
  autostart: false, // iniciar con el sistema
  latestSeen: '', // la última versión publicada que se llegó a ver (para bloquear una versión vieja aunque no haya conexión)
  linkPreviews: true, // crear vistas previas de los enlaces que envío
  afkMute: true, // en una llamada, silenciar el micrófono tras 30 min de inactividad
  afkLeave: true, // y salir de la llamada tras 1 h
  rcClipboard: false, // control remoto: ofrecer además copiar y pegar texto (se confirma en el diálogo de cada sesión)
  latShare: true, // contar a los demás mis latencias (y lo cargado que va mi equipo) para recomendar quién debería alojar una partida
  portsDetect: true, // avisar cuando se detecta en mi equipo un servidor de un juego conocido (solo mira los puertos en escucha, nada sale del equipo)
  recoveryAuto: true, // repartir mi cuenta sola entre amigos conectados (para recuperarla si pierdo el equipo) y repararlo cuando alguno falla
  recoveryKeep: true, // guardar solas (cifradas) las partes que me piden mis amigos para su recuperación
  portsAccept: true, // mostrar las ofertas de puertos que comparten mis amigos (nada se abre sin que yo lo pida)
  perfAuto: true, // ajustar sola la calidad de la aplicación según lo holgado que vaya el equipo
  overlay: false, // superposición de «quién habla» sobre otras ventanas (Windows y X11); se activa en la llamada o en Ajustes
  overlayCorner: 'tr', // tl | tr | bl | br
  overlaySize: 'm', // s | m | l
  overlayMode: 'speaking', // speaking = solo quien habla · all = todos los de la llamada
  firstRunAt: 0, // desde cuándo se usa (para recordar la copia de seguridad, una sola vez y sin insistir)
  backupAt: 0, // última copia de seguridad de la cuenta
  backupNagAt: 0 // último recordatorio de la copia
}

function createSettings(dir) {
  const file = path.join(dir, 'settings.json')
  let data = {}
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  const all = () => ({ ...DEFAULTS, ...data })
  return {
    all,
    get: (k) => all()[k],
    set(patch) {
      for (const [k, v] of Object.entries(patch || {})) if (k in DEFAULTS && typeof v === typeof DEFAULTS[k]) data[k] = v
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)) } catch {}
      return all()
    }
  }
}

module.exports = { createSettings, DEFAULTS }
