'use strict'
// Control remoto de pantalla — el ANFITRIÓN (quien comparte su pantalla entera y deja que otro la maneje).
//
// Es una máquina de estados sin Electron ni red: todo lo que toca el sistema (el diálogo de permiso, el aviso en pantalla, el atajo de
// emergencia, la inyección de ratón y teclado, la geometría de la pantalla) llega por parámetros. Así se prueba a fondo con dobles y las
// reglas de seguridad quedan en UN solo sitio.
//
//   idle ──req válida──▶ asking ──«Permitir esta vez»──▶ starting ──aviso+atajo+inyector listos──▶ active ──┐
//     ▲                     │ rechazo / plazo / se corta                      │ falla / se cancela          │ fin por cualquier causa
//     └─────────────────────┴─────────────────────────────────────────────────┴────────────────────────────┘
//
// REGLAS (cada una tiene su prueba en test/rc.host.test.js):
//  1. Nada se inyecta sin que la persona haya pulsado «Permitir esta vez» en un diálogo NATIVO de ESTA sesión. El permiso no se guarda.
//  2. Solo manda quien pidió, por la conexión directa por la que pidió: se compara la clave de la conexión (que pone el nodo) y un
//     identificador de sesión aleatorio que solo conocen los dos. Cualquier otro, o un mensaje de otra sala, se ignora sin más.
//  3. Con la sesión activa SIEMPRE hay un aviso visible y un atajo de emergencia; si no se pueden poner, no se empieza.
//  4. Se corta SOLA si: el controlador calla (DEAD_MS), pasan MAX_MS, se deja de compartir, se sale de la llamada, el aviso desaparece,
//     cambia la pantalla, el controlador se desconecta o la aplicación se cierra. Al cortar se sueltan todas las teclas y botones.
//  5. Un solo permiso a la vez, un solo diálogo a la vez y límites de peticiones (por persona y global) para que nadie acose.
const P = require('../core/rcproto')

const HEX64 = /^[0-9a-f]{64}$/

/** Las pruebas pueden ACORTAR los plazos y topes, nunca alargarlos: así no hay forma de aflojar la seguridad. */
function tighten(base, over) {
  const out = { ...base }
  if (over && typeof over === 'object') {
    for (const [k, v] of Object.entries(over)) if (Object.hasOwn(base, k) && typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = Math.min(base[k], v)
  }
  return out
}

const safe = (fn, dflt) => { try { return fn() } catch { return dflt } }

/** Espera una promesa como mucho `ms`; si tarda más o falla, lanza. */
function within(p, ms) {
  let t
  const timer = new Promise((_resolve, reject) => { t = setTimeout(() => reject(new Error('tarda demasiado')), ms) })
  return Promise.race([Promise.resolve(p), timer]).finally(() => clearTimeout(t))
}

/**
 * @typedef {object} HostDeps
 * @property {() => number} now
 * @property {{init():Promise<void>, moveTo(x:number,y:number):void, button(b:number,down:boolean):void, wheel(dx:number,dy:number):void, key(k:{evdev:number,sc:number,ext:number},down:boolean):void, close():void}} injector
 * @property {(info:{name:string,short:string,room:string,peerId:string}, signal:AbortSignal) => Promise<'allow'|'deny'|'block'|{answer:'allow'|'deny'|'block', clip?:boolean}>} confirm
 *   (con `clipboard` en las dependencias, el diálogo puede ofrecer además el portapapeles de texto: `{answer:'allow', clip:true}`)
 * @property {{read():string|Promise<string>, write(text:string):void|Promise<void>}} [clipboard] portapapeles de ESTE equipo; solo se usa si la persona lo permitió en el diálogo de esa sesión
 * @property {(info:{dir:'in'|'out', chars:number}) => void} [onClip] para avisar a la persona de cada vez que se toca su portapapeles
 * @property {{show(info:{name:string,short:string}):Promise<void>, hide():void, alive():boolean}} banner
 * @property {{register(fn:()=>void):boolean, unregister():void}} shortcut
 * @property {{open():Promise<({map(x:number,y:number):({x:number,y:number}|null), excluded(x:number,y:number):boolean, stale():boolean}|null)>|({map:Function, excluded:Function, stale:Function}|null)}} display
 * @property {() => ({ok:boolean, reason?:string})} capability
 * @property {(info:object) => void} [onState]
 * @property {(msg:string) => void} [log]
 * @property {object} [limits] solo para acortar plazos en pruebas
 */

class RcHost {
  /** @param {HostDeps} deps */
  constructor(deps) {
    this.d = deps
    this.L = tighten(P.LIMITS, deps.limits)
    this.state = 'idle' // idle | asking | starting | active
    this.gen = 0 // cada vez que algo se cancela o termina; las esperas pendientes lo comparan al volver
    this.s = null // sesión activa
    this.ask = null // petición pendiente de que la persona conteste
    this.starting = null // { cancel } mientras se prepara
    this.sharing = false // ¿se está compartiendo una pantalla entera?
    this.people = new Map() // clave de la persona -> { times, denied, blockedUntil, lastNo }
    this.dialogs = [] // instantes en que se enseñó un diálogo (tope global)
    this.stats = { accepted: 0, denied: 0, ignored: 0 }
  }

  log(msg) { try { this.d.log?.(msg) } catch {} }
  emitState(info) { try { this.d.onState?.({ state: this.state, ...info }) } catch {} }
  get active() { return this.state === 'active' }

  /** La interfaz avisa de si se comparte una pantalla entera (y se puede manejar). */
  setSharing(on) {
    this.sharing = !!on
    if (!on) this._abort('share')
  }

  /** La conexión con una persona (en esa sala) se ha caído. */
  peerGone(peerId, ctxId) {
    if (this.s && this.s.peerId === peerId && this.s.ctxId === ctxId) return this._endActive('lost', false)
    if (this.ask && this.ask.peerId === peerId && this.ask.ctxId === ctxId) return this._abort('lost')
    if (this.starting && this.starting.peerId === peerId && this.starting.ctxId === ctxId) return this._abort('lost')
  }

  /** Parar ya: botón del aviso, atajo de emergencia, colgar, cerrar la aplicación… (siempre se obedece). */
  stop(why = 'host') { this._abort(why) }

  /** Mensaje de control de `peerId` (la clave de su conexión, puesta por el nodo) en el contexto `ctx` (una sala). */
  async onMessage(peerId, raw, ctx) {
    try {
      if (typeof peerId !== 'string' || !HEX64.test(peerId) || !ctx || typeof ctx.send !== 'function') return
      const m = P.cleanMsg(raw)
      if (!m) return this._bad(peerId, ctx)
      if (m.k === 'req') return await this._onReq(peerId, m, ctx)
      if (m.k === 'in' || m.k === 'hb' || m.k === 'end' || m.k === 'cs' || m.k === 'cg') return this._onSession(peerId, m, ctx)
      // 'ok' y 'no' son para el controlador: aquí no pintan nada
    } catch (e) { this.log('error: ' + (e?.message || e)); this._abort('error') }
  }

  // ───────────── Petición ─────────────
  _person(peerId) {
    let r = this.people.get(peerId)
    if (!r) {
      if (this.people.size >= 500) this.people.delete(this.people.keys().next().value)
      r = { times: [], denied: 0, blockedUntil: 0, lastNo: 0 }
      this.people.set(peerId, r)
    }
    return r
  }

  async _onReq(peerId, m, ctx) {
    const now = this.d.now()
    const no = (why) => { safe(() => ctx.send({ k: 'no', rid: m.rid, why })) }
    const r = this._person(peerId)
    // Quien ya está bloqueado o pide demasiado no recibe respuesta continua (se le contesta como mucho cada 5 s)
    r.times = r.times.filter((t) => now - t < 60000)
    const blocked = now < r.blockedUntil
    if (blocked || r.times.length >= this.L.REQ_PER_MIN) {
      this.stats.ignored++
      if (now - r.lastNo >= 5000) { r.lastNo = now; no(blocked ? 'blocked' : 'rate') }
      return
    }
    r.times.push(now)
    if (this.state !== 'idle') return no('busy')
    const cap = safe(() => this.d.capability(), null)
    if (!cap || cap.ok !== true) return no('unsupported')
    if (!this.sharing) return no('notsharing')
    if (!safe(() => ctx.connected() && ctx.inCall(), false)) return no('nocall')
    this.dialogs = this.dialogs.filter((t) => now - t < 600000)
    if (this.dialogs.length >= this.L.GLOBAL_PER_10MIN) return no('rate')

    // ── Diálogo nativo ──
    const gen = ++this.gen
    const ac = new AbortController()
    this.state = 'asking'
    this.ask = { peerId, ctxId: ctx.id, rid: m.rid, ctx, ac, gen, deadline: now + this.L.ASK_MS }
    this.dialogs.push(now)
    this.emitState({ name: safe(() => ctx.name, '') })
    let answer = 'deny'
    let clip = false
    try {
      const r0 = await this.d.confirm({ name: P.safeLabel(ctx.name), short: String(ctx.short || '').slice(0, 12), room: P.safeLabel(ctx.room, 40), peerId, clash: safe(() => ctx.clash === true, false), ...(this.d.clipboard ? { clipOffered: true } : {}) }, ac.signal)
      answer = typeof r0 === 'string' ? r0 : r0?.answer
      clip = typeof r0 === 'object' && r0?.clip === true && !!this.d.clipboard
    } catch { answer = 'deny'; clip = false }
    if (this.gen !== gen || this.state !== 'asking') return // alguien lo canceló mientras tanto y ya contestó
    this.ask = null

    if (answer !== 'allow') {
      this.state = 'idle'
      this.gen++
      this.stats.denied++
      r.denied++
      if (answer === 'block') r.blockedUntil = Infinity // hasta cerrar la aplicación
      else if (r.denied >= this.L.BLOCK_AFTER) r.blockedUntil = this.d.now() + this.L.BLOCK_MS
      this.emitState({ why: 'denied' })
      return no(answer === 'block' ? 'blocked' : 'denied')
    }
    r.denied = 0
    // Entre el clic y ahora pudo cambiar cualquier cosa: se vuelve a comprobar todo
    const why = !this.sharing ? 'notsharing' : !safe(() => ctx.connected() && ctx.inCall(), false) ? 'nocall' : safe(() => this.d.capability()?.ok === true, false) ? null : 'unsupported'
    if (why) { this.state = 'idle'; this.gen++; this.emitState({ why }); return no(why) }
    return this._start(peerId, m.rid, ctx, clip)
  }

  // ───────────── Arranque ─────────────
  async _start(peerId, rid, ctx, clip = false) {
    const gen = ++this.gen
    this.state = 'starting'
    this.starting = { cancel: null, peerId, ctxId: ctx.id }
    const no = (why) => { safe(() => ctx.send({ k: 'no', rid, why })) }
    const info = { name: P.safeLabel(ctx.name), short: String(ctx.short || '').slice(0, 12) }
    let disp = null
    let failed = null
    try {
      // Primero el inyector (en Wayland, aquí el sistema enseña SU diálogo de permiso y hay que dar tiempo a una persona), y solo
      // cuando ya hay permiso se enseñan el aviso y el atajo: así nunca se anuncia un control que todavía no existe.
      const inj = this.d.injector
      await within(inj.init(), inj.interactive === true ? this.L.ASK_MS : this.L.START_MS)
      // La geometría se resuelve con el inyector ya conectado: se comprueba que coincide con la de Electron (si no, no se empieza)
      disp = await within(this.d.display.open(), this.L.START_MS)
      if (!disp) throw new Error('no se pudo saber qué pantalla se comparte')
      if (this.d.shortcut.register(() => this.stop('host')) !== true) throw new Error('no se pudo registrar el atajo de emergencia')
      await within(this.d.banner.show(info), this.L.START_MS)
      if (this.d.banner.alive() !== true) throw new Error('el aviso no está visible')
    } catch (e) { failed = e }
    const cancel = this.starting?.cancel
    this.starting = null
    if (failed || cancel || this.gen !== gen) {
      this._release()
      this.state = 'idle'
      this.gen++
      this.emitState({ why: failed ? 'error' : cancel })
      if (failed) this.log('no se pudo empezar: ' + (failed.message || failed))
      return no(failed ? (failed.code === 'denied' ? 'denied' : 'error') : cancel === 'share' ? 'notsharing' : cancel === 'call' ? 'nocall' : 'error')
    }
    const now = this.d.now()
    this.s = {
      peerId, ctxId: ctx.id, ctx, sid: P.newSid(), disp, name: info.name,
      seq: -1, start: now, lastSeen: now, lastHb: now,
      down: new Map(), btn: new Map(), // código/botón -> instante en que se pulsó
      bucket: new P.Bucket(this.L.EV_RATE, this.L.EV_BURST, now), drops: 0, bad: 0,
      clip: clip === true && !!this.d.clipboard, clipLast: -Infinity, clipOps: 0, // portapapeles: solo si se permitió en el diálogo
      blocked: false, blockedAt: 0 // ¿Windows no deja manejar la ventana de delante?
    }
    this.state = 'active'
    this.stats.accepted++
    this.log('sesión empezada con ' + peerId.slice(0, 8))
    this.emitState({ name: info.name })
    if (safe(() => ctx.send(this.s.clip ? { k: 'ok', rid, sid: this.s.sid, clip: true } : { k: 'ok', rid, sid: this.s.sid }), false) !== true) this._endActive('lost', false)
  }

  // ───────────── Sesión ─────────────
  _bad(peerId, ctx) {
    const s = this.s
    if (!s || this.state !== 'active' || peerId !== s.peerId || ctx?.id !== s.ctxId) return
    if (++s.bad > this.L.ABUSE_BAD) this._endActive('abuse')
  }

  _onSession(peerId, m, ctx) {
    const s = this.s
    if (this.state !== 'active' || !s) return
    if (peerId !== s.peerId || ctx.id !== s.ctxId) return // cualquier otra persona u otra sala: se ignora
    if (!P.sidEquals(m.sid, s.sid)) return this._bad(peerId, ctx)
    s.lastSeen = this.d.now()
    if (m.k === 'end') return this._endActive('stop', false)
    if (m.k === 'in') return this._input(s, m)
    if (m.k === 'cs' || m.k === 'cg') return this._clip(s, m) // devuelve una promesa: quien llama la espera
    // 'hb': basta con haber actualizado lastSeen
  }

  /** Portapapeles de texto: solo con permiso de ESTA sesión, de uno en uno y con tope. Cada vez se avisa a la persona. */
  async _clip(s, m) {
    const now = this.d.now()
    if (!s.clip) return this._bad(s.peerId, s.ctx) // un controlador legítimo no pide lo que no se le ofreció
    if (now - s.clipLast < this.L.CLIP_MIN_MS || s.clipOps >= this.L.CLIP_MAX_OPS) return // demasiado seguido: se descarta
    s.clipLast = now
    s.clipOps++
    const cb = this.d.clipboard
    if (m.k === 'cs') {
      try { await cb.write(m.text) } catch (e) { this.log('portapapeles: no se pudo escribir: ' + (e?.message || e)); return }
      safe(() => this.d.onClip?.({ dir: 'in', chars: m.text.length }))
      return
    }
    let text = ''
    try { text = String((await cb.read()) ?? '') } catch (e) { this.log('portapapeles: no se pudo leer: ' + (e?.message || e)); return }
    if (this.s !== s || this.state !== 'active') return // mientras se leía, la sesión acabó: no se manda nada
    if (text.length > P.MAX_CLIP_CHARS) text = text.slice(0, P.MAX_CLIP_CHARS)
    if (typeof text.toWellFormed === 'function') text = text.toWellFormed()
    if (!text) return // nada que mandar (o no es texto)
    if (safe(() => s.ctx.send({ k: 'cr', sid: s.sid, text }), false) === true) safe(() => this.d.onClip?.({ dir: 'out', chars: text.length }))
  }

  _input(s, m) {
    const now = this.d.now()
    if (m.seq <= s.seq) return this._bad(s.peerId, s.ctx) // repetido o desordenado: no se aplica
    s.seq = m.seq
    for (const e of m.evs) {
      if (this.state !== 'active') return
      if (!s.bucket.take(1, now)) {
        if (++s.drops > this.L.ABUSE_DROPS) return this._endActive('abuse')
        continue
      }
      try { this._apply(s, e, now) } catch (err) { this.log('el inyector falló: ' + (err?.message || err)); return this._endActive('error') }
    }
  }

  _apply(s, e, now) {
    const inj = this.d.injector
    switch (e.e) {
      case 'm': {
        const pt = s.disp.map(e.x, e.y)
        if (pt && !s.disp.excluded(e.x, e.y)) inj.moveTo(pt.x, pt.y)
        return
      }
      case 'd': {
        const pt = s.disp.map(e.x, e.y)
        if (!pt || s.disp.excluded(e.x, e.y)) return // dentro del aviso nunca se pulsa
        if (s.btn.has(e.b)) { s.btn.set(e.b, now); return }
        inj.moveTo(pt.x, pt.y)
        inj.button(e.b, true)
        s.btn.set(e.b, now)
        return
      }
      case 'u': {
        if (!s.btn.has(e.b)) return // solo se suelta lo que se pulsó aquí
        const pt = s.disp.map(e.x, e.y)
        if (pt && !s.disp.excluded(e.x, e.y)) inj.moveTo(pt.x, pt.y)
        s.btn.delete(e.b)
        inj.button(e.b, false)
        return
      }
      case 'w': return inj.wheel(e.dx, e.dy)
      case 'k': {
        const key = P.KEYS[e.c]
        if (!key) return
        if (e.d === 1) {
          if (s.down.has(e.c)) {
            s.down.set(e.c, now)
            // Windows no repite una tecla inyectada: el controlador manda sus repeticiones y aquí se vuelven a inyectar (salvo los modificadores)
            if (inj.autorepeat === false && !P.MODIFIERS.has(e.c)) inj.key(key, true)
            return
          }
          if (s.down.size >= this.L.MAX_DOWN_KEYS || P.forbiddenChord(e.c, s.down.keys())) return
          inj.key(key, true)
          s.down.set(e.c, now)
        } else if (s.down.has(e.c)) {
          s.down.delete(e.c)
          inj.key(key, false)
        }
        return
      }
    }
  }

  /** Reloj: se llama cada medio segundo mientras no esté en reposo. */
  tick() {
    const now = this.d.now()
    if (this.state === 'asking' && this.ask && now >= this.ask.deadline) return this._abort('timeout')
    const s = this.s
    if (this.state !== 'active' || !s) return
    if (now - s.lastSeen > this.L.DEAD_MS) return this._endActive('lost')
    if (now - s.start > this.L.MAX_MS) return this._endActive('max')
    if (safe(() => this.d.banner.alive(), false) !== true) return this._endActive('banner')
    if (safe(() => s.disp.stale(), true)) return this._endActive('error')
    if (!safe(() => s.ctx.connected(), false)) return this._endActive('lost', false)
    if (!safe(() => s.ctx.inCall(), false)) return this._endActive('call') // los dos tienen que seguir en la llamada
    // Windows no deja inyectar en una ventana de administrador ni en la pantalla de permisos (UAC): se avisa a los dos, sin cortar
    if (typeof this.d.injector.blocked === 'function' && now - s.blockedAt >= 1000) {
      s.blockedAt = now
      const b = !!safe(() => this.d.injector.blocked(), false)
      if (b !== s.blocked) {
        s.blocked = b
        safe(() => s.ctx.send({ k: 'note', sid: s.sid, code: b ? 'blocked' : 'clear' }))
        this.emitState({ name: s.name, note: b ? 'blocked' : 'clear' })
      }
    }
    // teclas y botones que llevan demasiado pulsados se sueltan
    for (const [c, at] of s.down) if (now - at > this.L.HOLD_MS) { s.down.delete(c); safe(() => this.d.injector.key(P.KEYS[c], false)) }
    for (const [b, at] of s.btn) if (now - at > this.L.HOLD_MS) { s.btn.delete(b); safe(() => this.d.injector.button(b, false)) }
    if (now - s.lastHb >= this.L.HB_MS) { s.lastHb = now; safe(() => s.ctx.send({ k: 'hb', sid: s.sid })) }
  }

  // ───────────── Fin ─────────────
  /** Cancela lo que haya (pregunta, arranque o sesión) por esta causa. */
  _abort(why) {
    if (this.state === 'asking' && this.ask) {
      const a = this.ask
      this.ask = null
      this.state = 'idle'
      this.gen++
      safe(() => a.ac.abort())
      safe(() => a.ctx.send({ k: 'no', rid: a.rid, why: why === 'share' ? 'notsharing' : why === 'timeout' ? 'timeout' : why === 'call' ? 'nocall' : 'denied' }))
      this.emitState({ why })
    } else if (this.state === 'starting' && this.starting) {
      this.starting.cancel = this.starting.cancel || why // la rutina de arranque lo ve al volver y lo deshace todo
      this.gen++
      safe(() => this.d.injector.close()) // si estaba esperando un diálogo del sistema, la espera acaba ya
    } else if (this.state === 'active') this._endActive(why)
  }

  /** Termina la sesión activa: PRIMERO deja de aceptar entrada, DESPUÉS suelta todo y retira el aviso, el atajo y el inyector. */
  _endActive(why, notify = true) {
    const s = this.s
    if (!s) return
    this.s = null
    this.state = 'idle'
    this.gen++
    this._releaseInputs(s)
    this._release()
    const endWhy = P.END_WHY.has(why) ? why : why === 'timeout' ? 'lost' : 'error'
    if (notify) safe(() => s.ctx.send({ k: 'end', sid: s.sid, why: endWhy }))
    this.log('sesión terminada: ' + why)
    this.emitState({ why })
  }

  _releaseInputs(s) {
    const inj = this.d.injector
    for (const c of s.down.keys()) safe(() => inj.key(P.KEYS[c], false))
    for (const b of s.btn.keys()) safe(() => inj.button(b, false))
    s.down.clear(); s.btn.clear()
  }

  /** Retira todo lo que se puso para la sesión; cada pieza por separado y repetible. */
  _release() {
    safe(() => this.d.shortcut.unregister())
    safe(() => this.d.banner.hide())
    safe(() => { const r = this.d.injector.close(); if (r && typeof r.catch === 'function') r.catch(() => {}) })
  }
}

module.exports = { RcHost, tighten }
