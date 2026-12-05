'use strict'
// Herramientas COMUNES de las plantillas de juego (sin Electron y SIN red): describir las opciones que la persona puede cambiar, leerlas con su
// valor actual y validar un cambio (TODO O NADA) antes de tocar ningún archivo. Cada plantilla decide DÓNDE se guardan (un `clave=valor`, un JSON…);
// aquí solo vive lo que no depende del juego.
//
// Una opción: `{k, label, hint?, t:'bool'|'int'|'enum'|'text', def, ...}` con `values` (enum: `[valor, texto]`), `min`/`max` (int), `max` (text: largo)
// y, en `bool`, `yes`/`no` por si el juego guarda 1/0 en vez de true/false.
const fs = require('fs')

/** El valor crudo (texto del archivo) → el valor tipado, o el de fábrica si no vale. */
function parseValue(o, raw) {
  if (raw === undefined || raw === null) return o.def
  const s = String(raw).trim()
  if (o.t === 'bool') return s === String(o.yes ?? 'true') ? true : s === String(o.no ?? 'false') ? false : o.def
  if (o.t === 'int') { const n = parseInt(s, 10); return Number.isFinite(n) ? Math.max(o.min, Math.min(o.max, n)) : o.def }
  if (o.t === 'enum') return o.values.some(([v]) => v === s) ? s : o.def
  return String(raw).slice(0, o.max)
}

/** Las opciones con su valor actual para la interfaz. `get(k)` devuelve el texto crudo guardado (o undefined). */
function describe(defs, get) {
  return defs.map((o) => ({
    k: o.k, label: o.label, hint: o.hint || null, t: o.t, values: o.values || null, min: o.min ?? null, max: o.max ?? null, value: parseValue(o, get(o.k))
  }))
}

/**
 * Valida un cambio completo. Devuelve `Map(clave → texto crudo para escribir)` o lanza con un mensaje claro: una opción desconocida, un tipo que
 * no es o un número fuera de rango NO deja pasar nada (todo o nada). Los textos pierden saltos de línea y barras invertidas.
 */
function plan(defs, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Datos no válidos.')
  const by = new Map(defs.map((o) => [o.k, o]))
  const out = new Map()
  for (const [k, v] of Object.entries(patch)) {
    const o = by.get(k)
    if (!o) throw new Error('Esa opción no se puede cambiar desde aquí.')
    if (o.t === 'bool') { if (typeof v !== 'boolean') throw new Error('Valor no válido.'); out.set(k, String(v ? (o.yes ?? 'true') : (o.no ?? 'false'))) } else if (o.t === 'int') { if (!Number.isInteger(v) || v < o.min || v > o.max) throw new Error(`«${o.label}» va de ${o.min} a ${o.max}.`); out.set(k, String(v)) } else if (o.t === 'enum') { if (typeof v !== 'string' || !o.values.some(([x]) => x === v)) throw new Error('Valor no válido.'); out.set(k, v) } else { if (typeof v !== 'string') throw new Error('Valor no válido.'); out.set(k, v.replace(/[\u0000-\u001f\u007f\\]/g, ' ').slice(0, o.max)) }
  }
  return out
}

// ───────────── Archivos `clave=valor` ─────────────
/** Lee un archivo `clave=valor` (comentarios con `#`) a un Map. Si no existe, queda vacío. */
function readKv(file, { sep = '=' } = {}) {
  const m = new Map()
  let text = ''
  try { text = fs.readFileSync(file, 'utf8').slice(0, 1_000_000) } catch { return m }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue
    const i = line.indexOf(sep)
    if (i > 0) m.set(line.slice(0, i).trim(), line.slice(i + 1))
  }
  return m
}

/**
 * Cambia (o añade) claves en un archivo `clave=valor` conservando TODO lo demás tal cual: comentarios, orden y claves que no se tocan.
 * Escribe a un archivo temporal y lo renombra, para que un fallo a medias no deje la configuración rota.
 */
function writeKv(file, set, { header = null } = {}) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch {}
  const lines = text ? text.split(/\r?\n/) : (header ? [header] : [])
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const seen = new Set()
  const out = lines.map((line) => {
    if (/^\s*#/.test(line)) return line
    const i = line.indexOf('=')
    const key = i > 0 ? line.slice(0, i).trim() : null
    if (key && set.has(key)) { seen.add(key); return `${key}=${set.get(key)}` }
    return line
  })
  for (const [k, v] of set) if (!seen.has(k)) out.push(`${k}=${v}`)
  const tmp = file + '.pchat-tmp'
  fs.writeFileSync(tmp, out.join('\n') + '\n')
  fs.renameSync(tmp, file)
}

// ───────────── Archivos JSON ─────────────
/** Lee un JSON de configuración. Devuelve `{}` si no existe; lanza si existe y no es un JSON válido (nunca se pisa algo que no se entiende). */
function readJson(file, { max = 2_000_000 } = {}) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return {}; throw e }
  if (text.length > max) throw new Error(`${require('path').basename(file)} es demasiado grande.`)
  if (!text.trim()) return {}
  let j
  try { j = JSON.parse(text) } catch { throw new Error(`${require('path').basename(file)} no es un JSON válido: arréglalo a mano antes de cambiar opciones desde Pchat.`) }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${require('path').basename(file)} no tiene el formato esperado.`)
  return j
}

function writeJson(file, obj) {
  const tmp = file + '.pchat-tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

/** Una lista de nombres guardada como JSON (`["Ana", {"name": "Beto", "reason": "…"}]`) → `[{name, reason?}]`, limpia y acotada. */
function readNameList(file, { nameRe, max = 500, keys = ['name', 'username'] } = {}) {
  let j
  try { j = JSON.parse(fs.readFileSync(file, 'utf8').slice(0, 2_000_000)) } catch { return [] }
  if (!Array.isArray(j)) return []
  const out = []
  for (const x of j.slice(0, max)) {
    const name = typeof x === 'string' ? x : keys.map((k) => x?.[k]).find((v) => typeof v === 'string')
    if (typeof name !== 'string' || !nameRe.test(name)) continue
    const reason = typeof x?.reason === 'string' ? x.reason.replace(/[\u0000-\u001f]/g, ' ').slice(0, 80) : ''
    out.push({ name, reason })
  }
  return out
}

module.exports = { parseValue, describe, plan, readKv, writeKv, readJson, writeJson, readNameList }
