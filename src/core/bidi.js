'use strict'
// Caracteres de control de dirección del texto (marcas, incrustaciones, anulaciones y aislamientos). En un nombre sirven para que
// «gpj.exe» se vea «exe.jpg», o para colar texto invertido en medio de otro: se quitan de lo que escribe otra persona y se muestra
// como nombre (usuario, canal, archivo recibido). Las letras de idiomas que se escriben al revés (árabe, hebreo) NO se tocan.
const BIDI = /[؜‎‏‪-‮⁦-⁩]/g
const stripBidi = (s) => String(s ?? '').replace(BIDI, '')
module.exports = { BIDI, stripBidi }
