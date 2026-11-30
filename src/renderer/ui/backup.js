// Copia de seguridad de la cuenta: ventana para crearla (la restauración vive en la pantalla de bienvenida, setup.js).
// Qué lleva y cómo se protege: src/core/backup.js. Aquí solo se elige la frase y se guarda el archivo.
import { h, $ } from '../util.js'
import { state } from '../state.js'
import { layer, toast } from './overlays.js'

const clean = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** Texto de «última copia» para Ajustes. */
export const backupLine = () => (state.backup?.at
  ? `Última copia: ${new Date(state.backup.at).toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })}.`
  : 'Aún no has hecho ninguna copia.')

/** @param {() => void} [onDone] se llama tras guardar (para refrescar Ajustes) */
export async function openBackup(onDone) {
  const { el, close } = layer('modal-bg')
  el.addEventListener('mousedown', (e) => { if (e.target === el) close() })
  let phrase = await window.humble.backupPhrase().catch(() => '')
  let own = false
  const code = h('code.inline.backup-phrase', phrase)
  const input = h('input.text', { placeholder: 'Tu frase (mínimo 10 caracteres)', spellcheck: false, autocomplete: 'off', maxLength: 200 })
  const error = h('div.setup-error')
  const copy = h('button.btn.secondary.small', { onclick: () => navigator.clipboard.writeText(phrase).then(() => toast('Frase copiada', 'ok'), () => toast('No se pudo copiar', 'warn')) }, 'Copiar')
  const toggle = h('button.btn.link.small', { onclick: () => { own = !own; paint() } })
  const save = h('button.btn.brand', { onclick: async () => {
    error.textContent = ''
    save.disabled = true
    try {
      const r = await window.humble.backupSave(own ? input.value : phrase, state.verified)
      if (r?.ok) {
        state.backup = { ...(state.backup || {}), at: r.at, due: false }
        toast('Copia guardada. Apunta la frase: sin ella no se puede abrir.', 'ok', 9000)
        close()
        onDone?.()
      }
    } catch (e) { error.textContent = clean(e) }
    save.disabled = false
  } }, 'Guardar archivo…')
  const phraseBox = h('div.field')
  const paint = () => {
    phraseBox.replaceChildren(
      ...(own
        ? [input]
        : [h('div.row', code, copy)]),
      toggle)
    toggle.textContent = own ? 'Usar la frase que propone la aplicación' : 'Prefiero escribir mi propia frase'
    if (own) input.focus()
  }
  paint()
  el.append(h('div.modal',
    h('div.modal-body',
      h('h2', 'Copia de seguridad de tu cuenta'),
      h('p', 'Se guardan en un archivo tu identidad, tu avatar y las llaves de tus salas, protegidos con una frase. Si cambias de PC o reinstalas, restáuralo desde la pantalla de bienvenida y tus amigos te verán como la misma persona. El historial no hace falta: te lo devuelven ellos al conectar.'),
      phraseBox,
      h('p.muted', 'Apunta la frase o guárdala en un gestor de contraseñas. Sin ella la copia no se puede abrir y nadie puede recuperarla. Guarda el archivo en un sitio que no sea este mismo equipo (un USB o tu nube).'),
      error),
    h('div.modal-foot', h('button.btn.link', { onclick: close }, 'Cancelar'), save)))
  $('.modal-foot .btn.brand', el)?.focus()
}
