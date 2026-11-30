// Pantalla de primer arranque cuando la aplicación no trae la llave: se pide el código de sala.
const $ = (id) => document.getElementById(id)
const error = (msg) => { $('error').textContent = msg || '' }

async function join(code, created) {
  error('')
  $('join').disabled = true
  try { await window.humble.roomJoin(code, created === true) } catch (e) {
    error(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    $('join').disabled = false
  }
}

$('join').addEventListener('click', () => join($('code').value))
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') join($('code').value) })

let created = null
$('create').addEventListener('click', async () => {
  created = await window.humble.roomCreate()
  $('newcode').textContent = created
  $('created').classList.remove('hidden')
})
$('copy').addEventListener('click', () => { navigator.clipboard.writeText(created); $('copy').textContent = 'Copiado' })
$('go').addEventListener('click', () => join(created, true))

// Restaurar la cuenta desde una copia (frase + archivo): al terminar la ventana se recarga sola con tus salas.
$('restore').addEventListener('click', () => { $('restoring').classList.remove('hidden'); $('phrase').focus() })
$('restoreGo').addEventListener('click', async () => {
  $('rerror').textContent = ''
  $('restoreGo').disabled = true
  try {
    const r = await window.humble.backupRestore($('phrase').value)
    if (r?.ok) {
      // Las marcas «verificado» de la copia se unen a las de este equipo (misma origen que la interfaz) y entonces se recarga
      try {
        const cur = JSON.parse(localStorage.getItem('hc.verified') || '{}')
        localStorage.setItem('hc.verified', JSON.stringify({ ...(r.verified || {}), ...cur }))
      } catch {}
      await window.humble.uiReload()
    }
  } catch (e) {
    $('rerror').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  }
  $('restoreGo').disabled = false
})
$('phrase').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('restoreGo').click() })
