// Aviso permanente de control remoto: dice quién maneja la pantalla y deja detenerlo. Todo el texto entra con textContent (el nombre lo
// escribe otra persona).
const q = new URLSearchParams(location.search)
const name = (q.get('n') || 'Alguien').slice(0, 40)
const key = (q.get('k') || '').slice(0, 30)
const txt = document.getElementById('txt')
txt.textContent = `${name} está controlando tu pantalla`
const small = document.createElement('small')
small.textContent = key ? `Para cortarlo ya: ${key}` : 'Para cortarlo: «Detener» o el indicador de pantalla compartida de tu escritorio'
txt.append(small)
document.getElementById('stop').addEventListener('click', () => window.rcBanner?.stop())
