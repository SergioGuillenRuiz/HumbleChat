'use strict'
// Compartir un puerto con la sala: el protocolo, PURO (sin red ni Electron), para poder probarlo a fondo.
//
// Quién habla con quién: el ANFITRIÓN tiene un servicio en su propio equipo (un servidor de juego, una web de pruebas…) y se lo ofrece a
// miembros concretos de la sala; el CLIENTE, si quiere, abre un puerto local en su equipo y todo lo que entra por él viaja cifrado por la
// conexión directa con el anfitrión hasta ese servicio. Nadie ve la dirección (IP) de nadie: va por la conexión que ya existe entre miembros.
//
// Mensajes de control (JSON, `{t:'pt', d}` por la conexión directa; el emisor es SIEMPRE la clave de la conexión, nunca lo que diga el mensaje):
//   anfitrión → cliente:  offer {id,p,n,h}   revoke {id}   ok {c}   err {c,w}   hclose {c}   hack {c,n}
//   cliente → anfitrión:  open {id,c}   cclose {c}   cack {c,n}
// Los datos van en tramas binarias de tipo 4 (ver frames.js): [bandera: 1 = del cliente][canal u32][datos].
//   c = número de canal (lo elige el cliente), n = bytes consumidos (control de flujo), id = identificador de lo compartido.
//
// Regla de oro: lo que no encaja EXACTAMENTE con el esquema se descarta (claves de más, tipos raros, números fuera de rango).
const crypto = require('crypto')

const SHARE_ID = /^[0-9a-f]{32}$/
const MAX_BYTES = 512 // un mensaje de control cabe de sobra

/** Plazos y topes. Son fijos: las pruebas solo pueden ACORTAR plazos (`tighten`). */
const LIMITS = Object.freeze({
  MAX_SHARES: 8, // puertos que una persona ofrece a la vez
  MAX_ALLOW: 32, // personas elegidas por cada uno
  MAX_OFFERS_FROM: 8, // ofertas que se guardan de cada anfitrión
  MAX_OFFERS: 64, // ofertas en total
  MAX_USES: 8, // puertos locales abiertos a la vez (los que tú decides usar)
  CHANS_PER_SHARE: 32, // conexiones simultáneas de una persona a un puerto
  CHANS_PER_PEER: 48, // …a todos los puertos de un anfitrión
  CHANS_TOTAL: 96, // …entre todas las personas
  CONNECT_MS: 10_000, // el anfitrión espera como mucho esto a conectar con su servicio
  OK_MS: 15_000, // el cliente espera como mucho esto la respuesta del anfitrión
  OPEN_RATE: 20, // aperturas de conexión por segundo y persona (una web abre una decena de golpe)
  OPEN_BURST: 30,
  CHUNK: 16 * 1024, // bytes de datos por trama
  WINDOW: 512 * 1024, // bytes de cada conexión TCP que pueden ir sin confirmar
  PEER_WINDOW: 2 * 1024 * 1024, // …y de todas las conexiones TCP con una misma persona
  UDP_IDLE_MS: 60_000, // un flujo UDP sin tráfico se cierra
  UDP_PPS: 4000, // datagramas por segundo y persona (el resto se descarta)
  UDP_BURST: 800,
  UDP_PRE: 16, // datagramas que se guardan mientras se abre un flujo UDP
  UDP_MAX_BACKLOG: 256 * 1024, // si la conexión lleva más de esto sin salir, los datagramas se descartan (como UDP)
  CONN_NOTICE_MS: 10_000, // aviso al anfitrión de una conexión: como mucho uno cada tanto por persona y puerto
  OFFER_GRACE_MS: 90_000, // si el anfitrión se desconecta, su oferta espera esto antes de borrarse
  OFFER_REPEAT_MS: 15_000, // el anfitrión repite sus ofertas a quienes puedan usarlas (quien acaba de ser admitido puede no haber sabido aún que lo es cuando llegó la primera)
  BAD_MSGS: 40, // mensajes inválidos de una persona antes de ignorarla del todo
  CREATE_BURST: 5, // intentos de compartir seguidos (cada uno abre un diálogo del sistema)…
  CREATE_RATE: 1 / 12 // …y después, uno cada 12 s: no se puede llenar la pantalla de diálogos
})

/** Motivos de rechazo que se pueden dar al cliente. Todos los demás casos se contestan «denied»: no se cuenta qué existe. */
const ERR_WHY = new Set(['denied', 'refused', 'timeout', 'limit', 'rate', 'gone', 'bad'])

/**
 * Puertos de servicios que casi nunca deben ofrecerse a nadie: o dan control del equipo, o suelen estar abiertos sin contraseña a lo
 * que llegue «desde este mismo equipo». No se prohíben (una persona puede querer dar acceso SSH a alguien de confianza), pero el
 * diálogo exige marcar una casilla expresa.
 */
const SENSITIVE = (() => {
  const t = new Map()
  const add = (ports, why) => { for (const p of ports) t.set(p, why) }
  add([2375, 2376], 'Docker: da control total del equipo y suele estar abierto sin contraseña')
  add([22], 'SSH: acceso a la terminal de este equipo')
  add([23], 'Telnet: acceso a la terminal sin cifrar')
  add([3389], 'Escritorio remoto de Windows')
  add([5900, 5901, 5902, 5903, 5904, 5905, 5906, 5907, 5908, 5909], 'Escritorio remoto (VNC)')
  add([135, 139, 445], 'Archivos y administración de Windows')
  add([5985, 5986], 'Administración remota de Windows')
  add([21], 'FTP: archivos de este equipo')
  add([2049], 'NFS: archivos de este equipo')
  add([631], 'Impresoras (CUPS)')
  add([25, 110, 143], 'Correo')
  add([1433, 1521, 3306, 5432, 5984, 27017, 27018, 9200, 9300, 6379, 11211], 'Base de datos o caché: suele estar abierta sin contraseña a lo que llegue «desde este mismo equipo»')
  add([5037, 5555], 'Android Debug Bridge: control de un móvil o tableta')
  return t
})()

/** Por qué un puerto merece más cuidado (texto para el diálogo), o null. */
function sensitiveReason(port) {
  const why = SENSITIVE.get(port)
  if (why) return why
  if (port < 1024) return 'Puerto reservado del sistema: normalmente lo usan servicios del propio equipo'
  return null
}

// ───────────── Validación ─────────────
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
/** El objeto tiene EXACTAMENTE estas claves (propias). */
const only = (o, ...keys) => { const own = Object.keys(o); return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k)) }
const int = (n, lo, hi) => typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi
/** Número de canal: lo elige el cliente; positivo y dentro de un u32. */
const isChan = (c) => int(c, 1, 0x7fffffff)
const isPort = (p) => int(p, 1, 65535)
const isProto = (p) => p === 'tcp' || p === 'udp'

/**
 * Texto de una persona para enseñarlo (nombre de lo compartido): sin controles ni marcas de dirección (una «‮» invertiría lo que se
 * lee), sin saltos de línea y corto. Lo escribe otro: aquí no se fía. Devuelve '' si no queda nada.
 */
function cleanName(s, max = 40) {
  if (typeof s !== 'string') return ''
  const t = s.normalize('NFKC').replace(/[\p{C}\p{Zl}\p{Zp}؜‎‏‪-‮⁦-⁩]/gu, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

/** Un mensaje de control completo → copia limpia `{k, …}` o null. Nunca lanza. */
function cleanMsg(d) {
  try {
    if (!isObj(d) || typeof d.k !== 'string') return null
    if (JSON.stringify(d).length > MAX_BYTES) return null
    switch (d.k) {
      case 'offer': {
        if (!only(d, 'k', 'id', 'p', 'n', 'h') || !SHARE_ID.test(d.id) || !isProto(d.p) || !isPort(d.h) || typeof d.n !== 'string') return null
        const n = cleanName(d.n)
        return n ? { k: 'offer', id: d.id, p: d.p, n, h: d.h } : null
      }
      case 'revoke': return only(d, 'k', 'id') && SHARE_ID.test(d.id) ? { k: 'revoke', id: d.id } : null
      case 'open': return only(d, 'k', 'id', 'c') && SHARE_ID.test(d.id) && isChan(d.c) ? { k: 'open', id: d.id, c: d.c } : null
      case 'ok': return only(d, 'k', 'c') && isChan(d.c) ? { k: 'ok', c: d.c } : null
      case 'err': return only(d, 'k', 'c', 'w') && isChan(d.c) && ERR_WHY.has(d.w) ? { k: 'err', c: d.c, w: d.w } : null
      case 'hclose': return only(d, 'k', 'c') && isChan(d.c) ? { k: 'hclose', c: d.c } : null
      case 'cclose': return only(d, 'k', 'c') && isChan(d.c) ? { k: 'cclose', c: d.c } : null
      case 'hack': case 'cack': return only(d, 'k', 'c', 'n') && isChan(d.c) && int(d.n, 1, 2 ** 31) ? { k: d.k, c: d.c, n: d.n } : null
      default: return null
    }
  } catch { return null }
}

// ───────────── Utilidades ─────────────
const newShareId = () => crypto.randomBytes(16).toString('hex')

/** Cubo de fichas: `take(n, now)` es true si hay fichas; se rellena a `rate` por segundo hasta `burst`. */
class Bucket {
  constructor(rate, burst, now) { this.rate = rate; this.burst = burst; this.tokens = burst; this.at = now }
  take(n, now) {
    const dt = Math.max(0, now - this.at)
    this.at = now
    this.tokens = Math.min(this.burst, this.tokens + (dt / 1000) * this.rate)
    if (this.tokens < n) return false
    this.tokens -= n
    return true
  }
}

/** Los plazos de las pruebas solo pueden ser MÁS CORTOS que los reales (y solo los de tiempo). */
function tighten(limits, over) {
  const out = { ...limits }
  if (!isObj(over)) return Object.freeze(out)
  for (const k of ['CONNECT_MS', 'OK_MS', 'UDP_IDLE_MS', 'OFFER_GRACE_MS', 'CONN_NOTICE_MS', 'OFFER_REPEAT_MS']) {
    if (Number.isFinite(over[k]) && over[k] > 0 && over[k] < limits[k]) out[k] = over[k]
  }
  return Object.freeze(out)
}

module.exports = { SHARE_ID, MAX_BYTES, LIMITS, ERR_WHY, SENSITIVE, sensitiveReason, cleanName, cleanMsg, newShareId, Bucket, tighten, isPort, isProto, isChan }
