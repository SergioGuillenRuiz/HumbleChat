'use strict'
// Copias de seguridad de los servidores de juego: un .tar.gz por copia en `<datos>/gameservers/backups/<id>/`, sin Electron y sin red.
// El nombre del archivo ES el registro (`AAAAMMDD-HHMMSS-<manual|auto|previa>.tar.gz`, hora UTC): no hay otro índice que se pueda desordenar.
//
// Reglas (no las aflojes): (1) una copia solo guarda lo que decide `gamesaves.savePlan` (mundos y listas en Minecraft; en el resto, todo
// menos programas, comprimidos y registros) y nunca sigue enlaces; (2) restaurar se niega con el servidor encendido (lo comprueba quien
// llama), SIEMPRE hace antes una copia «previa» de lo que hay y descomprime en una carpeta aparte: si la copia está dañada no se toca nada;
// (3) solo se pisan los nombres de primer nivel que trae la copia, y a ellos mismos se les devuelve su sitio si algo falla; (4) los nombres
// de copia que llegan de la interfaz se comprueban con una expresión estricta antes de tocar el disco.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const tar = require('./tarlite')
const saves = require('./gamesaves')

const NAME = /^(\d{8}-\d{6})-(manual|auto|previa)\.tar\.gz$/
const KINDS = ['manual', 'auto', 'previa']
const LIMITS = Object.freeze({ MAX_MANUAL: 40, KEEP_PREVIA: 3, HOT_WAIT_MS: 8000 })

const stamp = (d) => { const p = (n, l = 2) => String(n).padStart(l, '0'); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}` }
const parseStamp = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15))

class BackupError extends Error {}

class Backups {
  /** @param {{dir:string, log?:(m:string)=>void, limits?:object}} o `dir` = carpeta donde viven las copias de TODOS los servidores */
  constructor(o) {
    this.dir = o.dir
    this.log = o.log || (() => {})
    this.limits = Object.freeze({ ...LIMITS, ...(o.limits && typeof o.limits === 'object' ? Object.fromEntries(Object.entries(o.limits).filter(([k, v]) => k in LIMITS && Number.isFinite(v) && v > 0 && v <= LIMITS[k])) : {}) })
    this.busy = new Map() // id de servidor → 'copia' | 'restaurar' (una cosa a la vez por servidor)
  }

  folder(id) {
    if (!/^[0-9a-f]{12}$/.test(String(id))) throw new BackupError('Servidor no válido.')
    return path.join(this.dir, id)
  }

  isBusy(id) { return this.busy.get(id) || null }

  /** Las copias de un servidor, las más nuevas primero. */
  async list(id) {
    const dir = this.folder(id)
    let names = []
    try { names = await fs.promises.readdir(dir) } catch { return [] }
    const out = []
    for (const n of names) {
      const m = NAME.exec(n)
      if (!m) continue
      try { const st = await fs.promises.stat(path.join(dir, n)); if (st.isFile()) out.push({ name: n, kind: m[2], at: parseStamp(m[1]), size: st.size }) } catch {}
    }
    return out.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1))
  }

  async totalSize(id) { return (await this.list(id)).reduce((n, b) => n + b.size, 0) }

  _lock(id, what) {
    if (this.busy.has(id)) throw new BackupError(this.busy.get(id) === 'restaurar' ? 'Se está restaurando una copia: espera a que termine.' : 'Ya hay una copia en marcha: espera a que termine.')
    this.busy.set(id, what)
  }

  /**
   * Hace una copia. `freeze`/`thaw` (opcionales) son para servidores ENCENDIDOS: piden al juego que deje de escribir (Minecraft: `save-off` +
   * `save-all flush`) mientras se recorre la carpeta y que vuelva a escribir al acabar, pase lo que pase.
   * @param {{id:string, dir:string, game:string|null}} rec
   * @param {{kind?:'manual'|'auto'|'previa', freeze?:()=>Promise<any>, thaw?:()=>Promise<any>, signal?:AbortSignal, onProgress?:Function, keep?:number, _locked?:boolean}} [o]
   */
  async create(rec, o = {}) {
    const kind = KINDS.includes(o.kind) ? o.kind : 'manual'
    if (!o._locked) this._lock(rec.id, 'copia')
    let frozen = false
    try {
      const have = await this.list(rec.id)
      if (kind === 'manual' && have.filter((b) => b.kind === 'manual').length >= this.limits.MAX_MANUAL) throw new BackupError(`Ya tienes ${this.limits.MAX_MANUAL} copias manuales: borra alguna antes de hacer otra.`)
      if (o.freeze) { try { await o.freeze(); frozen = true } catch (e) { this.log('copias: no se pudo congelar el guardado: ' + e.message) } }
      const plan = await saves.savePlan(rec.dir, rec.game)
      if (plan.tooBig) throw new BackupError('Esta carpeta es demasiado grande para una copia automática. Guarda aparte lo que te importe.')
      if (!plan.files) throw new BackupError('Todavía no hay nada que guardar: el servidor aún no ha creado su mundo.')
      const dir = this.folder(rec.id)
      fs.mkdirSync(dir, { recursive: true })
      let t = Date.now()
      let name
      for (;;) { name = `${stamp(new Date(t))}-${kind}.tar.gz`; if (!fs.existsSync(path.join(dir, name))) break; t += 1000 }
      const dest = path.join(dir, name)
      let r
      try { r = await tar.writeArchive(dest, plan.entries, { signal: o.signal, onProgress: o.onProgress }) } catch (e) {
        if (e?.code === 'ENOSPC') throw new BackupError('No queda espacio en el disco para la copia.')
        throw e
      }
      const st = fs.statSync(dest)
      this.log(`copias: ${name} (${r.files} archivos, ${st.size} bytes)`)
      const out = { name, kind, at: parseStamp(name.slice(0, 15)), size: st.size, files: r.files, skipped: plan.skipped }
      await this.prune(rec.id, { keep: o.keep }).catch(() => {})
      return out
    } finally {
      if (frozen && o.thaw) { try { await o.thaw() } catch {} }
      if (!o._locked) this.busy.delete(rec.id)
    }
  }

  /** Borra las automáticas que sobran (y las «previa» más viejas). Las manuales nunca se borran solas. */
  async prune(id, { keep } = {}) {
    const all = await this.list(id)
    const drop = []
    if (Number.isInteger(keep) && keep > 0) drop.push(...all.filter((b) => b.kind === 'auto').slice(keep))
    drop.push(...all.filter((b) => b.kind === 'previa').slice(this.limits.KEEP_PREVIA))
    for (const b of drop) { try { fs.rmSync(path.join(this.folder(id), b.name), { force: true }) } catch {} }
    return drop.length
  }

  async remove(id, name) {
    if (!NAME.test(String(name))) throw new BackupError('Esa copia no existe.')
    const file = path.join(this.folder(id), name)
    if (!fs.existsSync(file)) throw new BackupError('Esa copia ya no existe.')
    if (this.busy.get(id) === 'restaurar') throw new BackupError('Se está restaurando una copia: espera a que termine.')
    fs.rmSync(file, { force: true })
    return true
  }

  file(id, name) {
    if (!NAME.test(String(name))) throw new BackupError('Esa copia no existe.')
    const file = path.join(this.folder(id), name)
    if (!fs.existsSync(file)) throw new BackupError('Esa copia ya no existe.')
    return file
  }

  /**
   * Devuelve el servidor al estado de una copia. El servidor TIENE que estar apagado (lo comprueba quien llama). Antes se guarda una copia
   * «previa» de lo que hay ahora, así que restaurar siempre se puede deshacer restaurando esa.
   */
  async restore(rec, name, { signal } = {}) {
    const file = this.file(rec.id, name)
    this._lock(rec.id, 'restaurar')
    const rand = crypto.randomBytes(4).toString('hex')
    const tmp = path.join(rec.dir, '.pchat-restore-' + rand)
    const old = path.join(rec.dir, '.pchat-old-' + rand)
    const moved = [] // [nombre] ya apartados a `old`
    const placed = [] // [nombre] ya puestos desde `tmp`
    try {
      try { await this.create(rec, { kind: 'previa', _locked: true, signal }) } catch (e) { if (!(e instanceof BackupError)) throw e } // sin nada que guardar aún: se sigue
      const r = await tar.extractArchive(file, tmp, { signal })
      if (!r.top.length) throw new BackupError('Esa copia está vacía.')
      fs.mkdirSync(old, { recursive: true })
      try {
        for (const n of r.top) {
          if (!/^[^\\/:\u0000-\u001f]+$/.test(n) || n === '.' || n === '..' || n.startsWith('.pchat-')) throw new BackupError('La copia trae un nombre que no se puede restaurar.')
          const dest = path.join(rec.dir, n)
          if (fs.lstatSync(dest, { throwIfNoEntry: false })) { fs.renameSync(dest, path.join(old, n)); moved.push(n) }
          fs.renameSync(path.join(tmp, n), dest); placed.push(n)
        }
      } catch (e) { // algo falló a medias: cada cosa vuelve a su sitio
        for (const n of placed.reverse()) { try { fs.rmSync(path.join(rec.dir, n), { recursive: true, force: true }) } catch {} }
        for (const n of moved.reverse()) { try { fs.renameSync(path.join(old, n), path.join(rec.dir, n)) } catch {} }
        throw e
      }
      this.log(`copias: restaurada ${name} (${r.files} archivos)`)
      return { files: r.files, top: r.top }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
      try { fs.rmSync(old, { recursive: true, force: true }) } catch {}
      this.busy.delete(rec.id)
    }
  }

  /** Al quitar un servidor se pueden borrar sus copias (solo si la persona lo pide). */
  async wipe(id) { fs.rmSync(this.folder(id), { recursive: true, force: true }); return true }
}

module.exports = { Backups, BackupError, NAME, LIMITS }
