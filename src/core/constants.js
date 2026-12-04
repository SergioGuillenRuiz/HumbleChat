'use strict'
// Lo único "configurable" de la app vive aquí, en código. Sin menús, sin ficheros.

const SERVER_NAME = 'Pchat'

const CHANNELS = [
  { id: 'general', type: 'text', name: 'general', topic: 'Charla general' },
  { id: 'fotos', type: 'text', name: 'fotos', topic: 'Imágenes y capturas' },
  { id: 'voz-general', type: 'voice', name: 'General' },
  { id: 'voz-juegos', type: 'voice', name: 'Juegos' }
]

const LIMITS = {
  text: 4000, // caracteres por mensaje
  name: 32, // caracteres por nombre
  channelName: 24, // caracteres por nombre de canal
  channels: 40, // canales como máximo (texto + voz)
  attachments: 6, // adjuntos por mensaje
  blob: 25 * 1024 * 1024, // bytes por adjunto al ENVIAR (lo más grande va por envío directo, sin guardarse en la sala)
  blobRecv: 64 * 1024 * 1024, // lo que se acepta recibir (adjuntos de versiones anteriores, que dejaban hasta 64 MB)
  autoBlob: 16 * 1024 * 1024, // las imágenes hasta este tamaño se descargan solas; el resto, al pedirlas
  thumb: 14000, // caracteres (base64) de la miniatura de una imagen: se guarda siempre en el historial
  avatar: 256 * 1024, // bytes por avatar
  frame: 4 * 1024 * 1024, // bytes por trama de red
  blobChunk: 48 * 1024
}

const PROTOCOL = 7 // 2: eventos firmados · 3: editar, reaccionar y responder · 4: canales, fijados, directos, avatares, vistas previas, archivos · 5: gobierno de la sala (votaciones, representantes, llave por épocas; rpr/rsg, presencia y señales retransmitidas, son aditivos y no cambian la versión) · 6: los directos nuevos llevan una etiqueta (`tag`) en vez del destinatario en claro (`to`): una versión anterior los descartaría y se le quedaría un hueco en la cadena de su autor · 7: reglas opcionales de la sala (propuesta `norma`): una versión anterior descartaría esa propuesta y se le quedaría un hueco en la cadena de su autor

// Servidores STUN públicos para WebRTC (voz). No hay TURN: necesitaría un servidor.
const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' }
]

module.exports = { SERVER_NAME, CHANNELS, LIMITS, PROTOCOL, ICE_SERVERS }
