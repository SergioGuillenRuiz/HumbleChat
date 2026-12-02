// Página de la superposición: pinta las filas que le manda el proceso principal. Todo con textContent (los nombres los escribe otra persona).
const list = document.getElementById('list')
window.overlay.onData((d) => {
  if (!d || !Array.isArray(d.rows)) return
  document.body.dataset.size = ['s', 'm', 'l'].includes(d.size) ? d.size : 'm'
  const out = []
  for (const r of d.rows) {
    const row = document.createElement('div')
    row.className = 'row' + (r.s ? ' s' : '')
    const av = document.createElement('div')
    av.className = 'av'
    av.style.background = /^#[0-9a-f]{6}$/i.test(r.c) ? r.c : '#5865f2'
    av.textContent = ([...String(r.n).trim()][0] || '?').toUpperCase()
    if (/^[0-9a-f]{64}$/.test(r.a)) { // foto de perfil encima de la inicial; si no llega, se queda la inicial
      const img = document.createElement('img')
      img.alt = ''; img.draggable = false
      img.addEventListener('error', () => img.remove())
      img.src = `humble://blob/${r.a}?m=image/webp`
      av.append(img)
    }
    const nm = document.createElement('div')
    nm.className = 'nm'
    nm.textContent = String(r.n)
    row.append(av, nm)
    out.push(row)
  }
  if (d.more > 0) { const m = document.createElement('div'); m.className = 'row more'; m.textContent = `+${d.more} más`; out.push(m) }
  list.replaceChildren(...out)
})
