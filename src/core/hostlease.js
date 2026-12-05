'use strict'
// Alojamiento rotativo — el modelo del TURNO (PURO: sin red, sin Electron, sin temporizadores y sin leer el reloj; todo recibe «ahora»).
//
// Un servidor «rotativo» es uno cuyo mundo se copia entre varios miembros de la sala para que no dependa de una sola persona. Solo UNA
// lo aloja cada vez (el TITULAR); quienes quieren poder alojarlo (los CANDIDATOS) guardan una copia con su versión `{gen, seq, wv}`.
// Cada titular tiene una GENERACIÓN (`gen`) mayor que la del anterior; la copia se ordena por (gen, seq, wv).
//
// No hay árbitro: cada equipo decide con lo que oye DIRECTAMENTE de los demás (la identidad es la de la conexión, nunca la del mensaje) y
// el reparto es determinista, así que todos llegan al mismo reparto sin ponerse de acuerdo:
//  · el turno de un candidato es el orden de sha256(sid|gen|id) entre los que tienen la copia más reciente; cada uno espera `idx × TURN_MS`
//    antes de reclamar, y tras reclamar espera `CLAIM_MS` por si otro con mejor turno reclamó a la vez (gana la mayor `gen`, y a igual
//    `gen`, el menor hash: el perdedor cede, con lo que dos titulares no duran más que lo que tarda en llegarles el aviso del otro);
//  · si el titular se cae (sin latidos `LEASE_MS`) el turno pasa solo; si lo suelta él (`rel`) pasa enseguida; y si lo APAGÓ a propósito para
//    todos, nadie lo vuelve a encender hasta que alguien lo pida (`req`);
//  · no se reclama con una copia más antigua que la mejor que se ha visto en línea (se perdería progreso): hace falta que la persona lo
//    confirme (`force`).
//
// LÍMITE QUE NO SE PUEDE QUITAR sin un servidor central: con la red partida en dos, cada mitad puede elegir su titular. Al volver a verse
// gana la mayor `gen` (y a igual `gen`, el menor hash) y quien pierde guarda lo suyo como copia «previa» antes de ser sustituido.
const crypto = require('crypto')

const LEASE_MS = 30_000 // sin latidos del titular (y sin verlo conectado) durante este tiempo se da por caído
const TURN_MS = 4_000 // escalón entre candidatos: el primero espera 0, el segundo 4 s…
const CLAIM_MS = 2_500 // tras anunciar que lo va a alojar, espera por si otro con mejor turno reclamó a la vez
const BEAT_MS = 5_000 // cada cuánto avisa el titular a los candidatos de que sigue
const GRACE_MS = 8_000 // al arrancar, un margen para conectar con los demás y enterarse de quién lo tiene antes de reclamarlo
const MAX_GEN = 2 ** 40

const HEX64 = /^[0-9a-f]{64}$/
const isInt = (n, hi = Number.MAX_SAFE_INTEGER) => Number.isInteger(n) && n >= 0 && n <= hi

/** Compara dos versiones `{gen, seq, wv}`: >0 si `a` es más reciente. `wv` solo desempata (es un hash: no hay «más nuevo», pero sí un orden fijo). */
function cmpVer(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.seq !== b.seq) return a.seq - b.seq
  return a.wv === b.wv ? 0 : a.wv < b.wv ? -1 : 1
}

/** La versión de la nada (quien aún no tiene copia). */
const NO_VER = Object.freeze({ gen: 0, seq: 0, wv: '' })
/** ¿Es la versión de la nada? (Se compara por contenido: una versión que viene del disco o de la red es un objeto nuevo, no `NO_VER`.) */
const isNoVer = (v) => !v || (v.gen === 0 && v.seq === 0 && v.wv === '')

function cleanVer(v) {
  if (!v || typeof v !== 'object') return null
  if (!isInt(v.gen, MAX_GEN) || !isInt(v.seq, MAX_GEN)) return null
  const wv = v.wv === '' ? '' : v.wv
  if (wv !== '' && !HEX64.test(wv)) return null
  return { gen: v.gen, seq: v.seq, wv }
}

/** El turno de `id` para la generación `gen` (menor = antes). Se reparte distinto en cada generación para no cargar siempre a la misma persona. */
function rankOf(sid, gen, id) {
  return crypto.createHash('sha256').update(`${sid}|${gen}|${id}`).digest('hex')
}

/** ¿La reclamación `a` gana a `b`? `{gen, id}`: mayor generación; a igual generación, el menor turno. */
function claimBeats(sid, a, b) {
  if (a.gen !== b.gen) return a.gen > b.gen
  return rankOf(sid, a.gen, a.id) < rankOf(sid, b.gen, b.id)
}

class Lease {
  /**
   * @param {string} sid id del servidor rotativo (hex)
   * @param {string} me mi identidad (hex64)
   * @param {number} now
   * @param {{leaseMs?:number, turnMs?:number, claimMs?:number, beatMs?:number, graceMs?:number, gen?:number}} [o] solo para pruebas: acortar plazos; `gen` = la última generación que se conocía (si se reinicia la aplicación)
   */
  constructor(sid, me, now, o = {}) {
    this.sid = sid
    this.me = me
    this.leaseMs = Math.min(LEASE_MS, o.leaseMs ?? LEASE_MS)
    this.turnMs = Math.min(TURN_MS, o.turnMs ?? TURN_MS)
    this.claimMs = Math.min(CLAIM_MS, o.claimMs ?? CLAIM_MS)
    this.beatMs = Math.min(BEAT_MS, o.beatMs ?? BEAT_MS)
    this.gen = isInt(o.gen, MAX_GEN) ? o.gen : 0 // la mayor generación que he oído
    this.holder = null // quién la tiene (según lo que oí directamente)
    this.ver = NO_VER // la versión de la copia que el titular dice tener
    this.bestSeen = NO_VER // la mejor copia de la que he oído hablar (aunque quien la tenga ya no esté en línea): con una peor no se enciende
    this.beatAt = 0
    this.freeAt = now + Math.min(GRACE_MS, o.graceMs ?? GRACE_MS) // desde cuándo está libre (si no hay titular)
    this.deadSince = 0
    this.mode = 'idle' // idle | claiming | holding
    this.claimAt = 0
    this.lastBeat = 0
    this.stopped = false // lo apagó a propósito para todos: no se enciende solo hasta que alguien lo pida
    this.wanted = false // alguien lo ha pedido (`req`)
  }

  /** ¿Qué reclamación tengo yo ahora mismo (si estoy reclamando o alojando)? */
  _mine() { return { gen: this.gen, id: this.me } }

  _adopt(from, gen, ver, now) {
    this.gen = gen
    this.holder = from
    this.beatAt = now
    this.deadSince = 0
    this.freeAt = 0
    this.stopped = false
    this.wanted = false
    if (ver) { this.ver = ver; this.noteVer(ver) }
  }

  /** Apunta la versión de una copia de la que me hablan (de un candidato, directamente): sirve para no encender con una más vieja. */
  noteVer(v) {
    const c = cleanVer(v)
    if (c && cmpVer(c, this.bestSeen) > 0) this.bestSeen = c
  }

  /**
   * Oigo un latido (o una reclamación, que es lo mismo con otro nombre) de `from`. Devuelve:
   *  `{ yield: true }`  yo estaba reclamando o alojando y `from` gana: hay que parar,
   *  `{ rebuke: true }` `from` pretende ser titular con una generación vieja o peor que la mía: hay que recordárselo (mandarle mi latido),
   *  `{}`               nada que hacer.
   * @param {string} from identidad de la CONEXIÓN
   */
  hearBeat(from, d, now) {
    if (!HEX64.test(from) || from === this.me || !d || !isInt(d.gen, MAX_GEN) || d.gen < 1) return {}
    const rival = { gen: d.gen, id: from }
    if (this.mode !== 'idle') {
      if (claimBeats(this.sid, rival, this._mine())) {
        const was = this.mode
        this.mode = 'idle'
        this._adopt(from, d.gen, cleanVer(d.ver), now)
        return { yield: true, was }
      }
      return { rebuke: true }
    }
    if (this.holder === null || this.holder === from) {
      if (d.gen < this.gen) return { rebuke: true } // un titular viejo que no se ha enterado
      this._adopt(from, d.gen, cleanVer(d.ver), now)
      return {}
    }
    if (claimBeats(this.sid, rival, { gen: this.gen, id: this.holder })) { this._adopt(from, d.gen, cleanVer(d.ver), now); return {} }
    return { rebuke: true }
  }

  /** El titular lo suelta. `pass` = pasa el turno (los demás lo encienden ya); sin `pass` lo ha apagado para todos. */
  hearRelease(from, d, now) {
    if (from !== this.holder || !d || d.gen !== this.gen) return false
    this.holder = null
    this.deadSince = 0
    this.freeAt = now
    this.stopped = d.pass !== true
    this.wanted = false
    return true
  }

  /** Alguien pide que se encienda (cuando lo habían apagado para todos). */
  hearRequest() { if (!this.holder) this.wanted = true }

  /** Alguien se retira de la sala o deja de ser candidato: si era el titular, queda libre. */
  forget(id, now) {
    if (id === this.holder) { this.holder = null; this.deadSince = 0; this.freeAt = now; this.stopped = false }
  }

  /** Dejo de reclamar o alojar (lo apagó la persona, falló el arranque…). `pass` como en `hearRelease`. Devuelve la generación que soltó o 0. */
  release(now, { pass = true } = {}) {
    if (this.mode === 'idle') return 0
    const gen = this.gen
    this.mode = 'idle'
    this.holder = null
    this.deadSince = 0
    this.freeAt = now
    this.stopped = pass !== true
    this.wanted = false
    return gen
  }

  /** Reclamo YA (la persona lo pidió, o es el primer servidor y no hay nadie más). Devuelve la generación nueva. */
  claimNow(now) {
    if (this.mode !== 'idle') return this.gen
    this.gen += 1
    this.mode = 'claiming'
    this.claimAt = now
    this.holder = this.me
    this.beatAt = now
    this.deadSince = 0
    this.stopped = false
    this.wanted = false
    return this.gen
  }

  /**
   * ¿El titular sigue ahí? Con conexión directa, por sus latidos; si solo se le ve a través de un amigo, por eso.
   * @param {{direct:(id:string)=>boolean, online:(id:string)=>boolean}} c
   */
  _holderAlive(now, c) {
    if (!this.holder) return false
    if (this.holder === this.me) return true
    if (c.direct(this.holder)) return now - this.beatAt < this.leaseMs
    return c.online(this.holder)
  }

  /**
   * El paso del reloj. Devuelve qué hay que hacer: `{ do: 'claim', gen }` (anuncia que lo vas a alojar), `{ do: 'host', gen }` (ya pasó el plazo
   * sin que nadie te ganara: enciéndelo), `{ do: 'beat' }` (manda un latido) o `{ do: 'none' }`; y en `why` lo que se está esperando.
   * @param {number} now
   * @param {object} c
   * @param {(id:string)=>boolean} c.direct conexión directa con él ahora
   * @param {(id:string)=>boolean} c.online conectado por cualquier camino
   * @param {Array<{id:string, ver:object}>} c.cands candidatos EN LÍNEA (sin mí) que pueden alojarlo
   * @param {object} c.myVer mi copia
   * @param {boolean} c.canHost puedo alojarlo ahora (carpeta enlazada, dispuesto, hueco para encender otro servidor)
   * @param {boolean} [c.force] la persona confirmó alojarlo aunque haya una copia más reciente en línea o en otro lado
   */
  tick(now, c) {
    if (this.mode === 'holding') {
      if (now - this.lastBeat >= this.beatMs) { this.lastBeat = now; return { do: 'beat', gen: this.gen } }
      return { do: 'none', why: 'holding' }
    }
    if (this.mode === 'claiming') {
      if (now - this.claimAt >= this.claimMs) { this.mode = 'holding'; this.lastBeat = now; return { do: 'host', gen: this.gen } }
      return { do: 'none', why: 'claiming' }
    }
    // idle
    const alive = this._holderAlive(now, c)
    if (this.holder && !alive) { if (!this.deadSince) this.deadSince = now } else this.deadSince = 0
    if (this.holder && alive) return { do: 'none', why: 'held' }
    const free = !this.holder || (this.deadSince && now - this.deadSince >= this.leaseMs)
    if (!free) return { do: 'none', why: 'dying' }
    if (!c.canHost) return { do: 'none', why: 'cannot' }
    if (this.stopped && !this.wanted && !c.force) return { do: 'none', why: 'stopped' }
    const mine = c.myVer || NO_VER
    let best = this.bestSeen
    if (cmpVer(mine, best) > 0) best = mine
    for (const x of c.cands) { const v = cleanVer(x.ver); if (v && cmpVer(v, best) > 0) best = v }
    if (!c.force && cmpVer(mine, best) < 0) return { do: 'none', why: 'stale', best }
    const pool = [{ id: this.me }, ...c.cands.filter((x) => { const v = cleanVer(x.ver); return v && cmpVer(v, best) === 0 })]
    const next = this.gen + 1
    pool.sort((a, b) => (rankOf(this.sid, next, a.id) < rankOf(this.sid, next, b.id) ? -1 : 1))
    const idx = c.force ? 0 : pool.findIndex((x) => x.id === this.me)
    const since = this.holder ? this.deadSince + this.leaseMs : this.freeAt
    if (now < since + idx * this.turnMs) return { do: 'none', why: 'turn', wait: since + idx * this.turnMs - now }
    this.claimNow(now)
    return { do: 'claim', gen: this.gen }
  }

  /** Lo que se enseña: quién lo tiene y en qué estado. */
  status(now, c) {
    const alive = this._holderAlive(now, c)
    return { mode: this.mode, holder: this.holder, gen: this.gen, ver: this.ver, alive, stopped: this.stopped && !this.holder, free: !this.holder }
  }
}

module.exports = { Lease, cmpVer, cleanVer, isNoVer, rankOf, claimBeats, NO_VER, LEASE_MS, TURN_MS, CLAIM_MS, BEAT_MS, GRACE_MS }
