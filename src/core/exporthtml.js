'use strict'
// Exportar el historial de una sala a un HTML autocontenido (sin scripts: todo lo que viene de los mensajes va escapado) y a un JSON
// legible. Sin Electron: reciben los mensajes ya leídos y devuelven texto, para poder probarlo.
const HEX64 = /^[0-9a-f]{64}$/

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const two = (n) => String(n).padStart(2, '0')
const fmtDate = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}` }

/** Nombre de archivo seguro para escribir en el disco de quien exporta (sin rutas, sin caracteres de control ni reservados). */
function safeFileName(name, fallback = 'archivo') {
  let s = String(name ?? '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s // nombres reservados de Windows
  if (s.length > 80) { const dot = s.lastIndexOf('.'); s = dot > 0 && s.length - dot <= 10 ? s.slice(0, 70) + s.slice(dot) : s.slice(0, 80) }
  return s || fallback
}

/** Texto de un mensaje: escapado, con las menciones como @nombre y los saltos de línea. */
function textHtml(text, nameOf) {
  return String(text ?? '').split(/(<@[0-9a-f]{64}>)/).map((part) => {
    const m = /^<@([0-9a-f]{64})>$/.exec(part)
    return m ? `<span class="men">@${esc(nameOf(m[1]))}</span>` : esc(part).replace(/\n/g, '<br>')
  }).join('')
}
const plainText = (text, nameOf) => String(text ?? '').replace(/<@([0-9a-f]{64})>/g, (_s, id) => '@' + nameOf(id))

const slug = (s, i) => 'sec' + i + '-' + String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)

/**
 * @param {object} o
 * @param {string} o.roomName
 * @param {number} o.exportedAt
 * @param {(id:string)=>string} o.nameOf
 * @param {Array<{title:string, kind:'canal'|'directo', events:Array}>} o.sections
 * @param {(att:object)=>string|null} [o.attRel] ruta relativa del archivo copiado de un adjunto (null = no se incluyó)
 * @returns {{html:string, json:object}}
 */
function buildExport({ roomName, exportedAt, nameOf, sections, attRel = () => null }) {
  const nm = (id) => (HEX64.test(id) ? nameOf(id) : 'desconocido')
  const total = sections.reduce((n, s) => n + s.events.length, 0)
  const body = sections.map((s, i) => {
    const msgs = s.events.map((e) => {
      const atts = (e.att || []).map((a) => {
        const rel = attRel(a)
        const label = esc(a.name || 'archivo')
        if (!rel) return `<div class="att">📎 ${label} <span class="muted">(no incluido)</span></div>`
        const href = esc(encodeURI(rel))
        return /^image\/(png|jpe?g|gif|webp|avif)$/i.test(a.mime || '')
          ? `<div class="att"><a href="${href}"><img src="${href}" alt="${label}"></a></div>`
          : `<div class="att">📎 <a href="${href}">${label}</a></div>`
      }).join('')
      return `<div class="msg"><div class="meta"><b>${esc(nm(e.a))}</b> <span class="muted">${esc(fmtDate(e.ts))}${e.edited ? ' · editado' : ''}</span></div>${e.text ? `<div class="txt">${textHtml(e.text, nm)}</div>` : ''}${atts}</div>`
    }).join('\n')
    return `<section id="${slug(s.title, i)}"><h2>${s.kind === 'canal' ? '#' : '✉ '}${esc(s.title)} <span class="muted">(${s.events.length})</span></h2>\n${msgs || '<p class="muted">Sin mensajes.</p>'}</section>`
  }).join('\n')
  const index = sections.map((s, i) => `<li><a href="#${slug(s.title, i)}">${s.kind === 'canal' ? '#' : '✉ '}${esc(s.title)}</a> <span class="muted">${s.events.length}</span></li>`).join('')
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'">
<title>${esc(roomName)} · historial</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:2em auto;padding:0 1em;color:#1e1f22;background:#fff}
h1{margin-bottom:0}.muted{color:#6d6f78;font-weight:400;font-size:.9em}
section{border-top:1px solid #dcdde1;margin-top:2em;padding-top:.5em}
.msg{margin:.7em 0}.meta{font-size:.9em}.txt{white-space:normal;word-wrap:anywhere}.men{background:#e0e7ff;border-radius:3px;padding:0 3px}
.att{margin:.3em 0}.att img{max-width:360px;max-height:300px;border-radius:6px}
@media (prefers-color-scheme:dark){body{color:#dbdee1;background:#1e1f22}section{border-color:#3f4147}.muted{color:#949ba4}.men{background:#3c4270}a{color:#8ea1e1}}
</style></head><body>
<h1>${esc(roomName)}</h1>
<p class="muted">Historial exportado el ${esc(fmtDate(exportedAt))} desde HumbleChat · ${total} mensajes. Es una copia de lo que había en este equipo.</p>
<ul>${index}</ul>
${body}
</body></html>
`
  const json = {
    sala: roomName,
    exportado: new Date(exportedAt).toISOString(),
    secciones: sections.map((s) => ({
      titulo: s.title, tipo: s.kind,
      mensajes: s.events.map((e) => ({
        id: `${e.a}:${e.n}`, autor: nm(e.a), autorId: e.a, fecha: new Date(e.ts).toISOString(), texto: plainText(e.text, nm),
        ...(e.edited ? { editado: true } : {}),
        ...(e.att?.length ? { adjuntos: e.att.map((a) => ({ nombre: a.name, tipo: a.mime, bytes: a.size, archivo: attRel(a) })) } : {})
      }))
    }))
  }
  return { html, json }
}

module.exports = { buildExport, safeFileName, esc, fmtDate }
