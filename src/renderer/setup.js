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

// Recuperar la cuenta con ayuda de amigos: este equipo enseña un código (de un solo uso), los amigos le dan su parte y, con las
// suficientes, la cuenta vuelve. La ventana se recarga sola con tus salas.
let recTimer = null
const recStop = () => { clearInterval(recTimer); recTimer = null }
$('recover').addEventListener('click', async () => {
  $('recerror').textContent = ''
  $('recovering').classList.remove('hidden')
  $('recovering').scrollIntoView({ block: 'start' }) // el código tiene que verse sin tener que desplazarse
  $('recprogress').textContent = 'Preparando…'
  try {
    const { code } = await window.humble.recoveryBegin()
    $('reccode').textContent = code
    $('recprogress').textContent = 'Esperando a tus amigos…'
    recStop()
    recTimer = setInterval(recPoll, 1000)
  } catch (e) {
    $('recerror').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    $('recprogress').textContent = ''
  }
})
async function recPoll() {
  let st
  try { st = await window.humble.recoveryStatus() } catch { return }
  if (st.state === 'listening') {
    const p = st.progress?.[0]
    $('recprogress').textContent = p ? `Han ayudado ${st.helpers.length} (${st.helpers.join(', ')}). Llevas ${p.have} de ${p.need} partes distintas.${st.restored ? ' (Algunas ya las tenías de antes.)' : ''}` : 'Esperando a tus amigos…'
  } else if (st.state === 'applying') {
    $('recprogress').textContent = 'Recuperando tu cuenta…'
  } else if (st.state === 'confirm') {
    // La cuenta ya está abierta, pero no se pone en este equipo hasta que la persona diga que es la suya
    recStop()
    $('recprogress').textContent = `Han ayudado ${st.helpers?.length ? st.helpers.join(', ') : 'tus amigos'}.`
    $('recwho').textContent = `Se ha recuperado la cuenta «${st.name}» con ${st.rooms} ${st.rooms === 1 ? 'sala' : 'salas'}${st.roomNames?.length ? ` (${st.roomNames.join(', ')})` : ''}. ¿Es la tuya?`
    $('recconfirm').classList.remove('hidden')
  } else if (st.state === 'done') {
    recStop()
    $('recprogress').textContent = `Listo: eres «${st.name}» otra vez, con ${st.rooms} ${st.rooms === 1 ? 'sala' : 'salas'}.`
    try {
      const cur = JSON.parse(localStorage.getItem('hc.verified') || '{}')
      localStorage.setItem('hc.verified', JSON.stringify({ ...(st.verified || {}), ...cur }))
    } catch {}
    await window.humble.uiReload()
  } else if (st.state === 'expired' || st.state === 'closed' || st.state === 'error') {
    recStop()
    $('recerror').textContent = st.state === 'expired' ? 'Se acabó el tiempo (12 horas). Vuelve a empezar para obtener otro código: las partes que ya te dieron se conservan.' : (st.error || 'La recuperación se cerró.')
    $('reccode').textContent = ''
  }
}
$('recyes').addEventListener('click', async () => {
  $('recyes').disabled = true
  try { await window.humble.recoveryConfirm() } catch (e) { $('recerror').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); $('recyes').disabled = false; return }
  recTimer = setInterval(recPoll, 700)
  $('recconfirm').classList.add('hidden')
})
$('recno').addEventListener('click', async () => {
  await window.humble.recoveryCancel().catch(() => {})
  $('recconfirm').classList.add('hidden')
  $('recovering').classList.add('hidden')
  $('reccode').textContent = ''
  $('recprogress').textContent = ''
})
$('reccopy').addEventListener('click', () => { navigator.clipboard.writeText($('reccode').textContent); $('reccopy').textContent = 'Copiado' })
$('reccancel').addEventListener('click', async () => {
  recStop()
  await window.humble.recoveryCancel().catch(() => {})
  $('recovering').classList.add('hidden')
  $('reccode').textContent = ''
  $('reccopy').textContent = 'Copiar código'
})
