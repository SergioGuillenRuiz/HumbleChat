// Emblemas de los juegos (para «Jugar juntos» y los servidores). Dibujados A MANO para Pchat, uno por uno, sobre una rejilla de 40 × 40:
// un cuadrado redondeado de color plano con una franja más oscura de «suelo» y un dibujo propio encima (ni logotipos oficiales de nadie ni
// iconos de conjuntos de stock: regla del proyecto, ver CLAUDE.md). Sin degradados ni identificadores, para que varios emblemas en pantalla
// no se pisen entre sí.
const card = (bg, inner, ground = true) => `<rect width="40" height="40" rx="9" fill="${bg}"/>${ground ? '<path d="M0 27.5Q20 23 40 27.5V31a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9Z" fill="#000" opacity=".16"/>' : ''}${inner}`
const gearTeeth = Array.from({ length: 8 }, (_, i) => `<rect x="17.6" y="8.2" width="4.8" height="6" rx="1.2" transform="rotate(${i * 45} 20 20)"/>`).join('')

const T = {
  // Minecraft: un bloque de hierba y tierra en perspectiva
  minecraft: card('#263241', '<path d="M20 7 33 14 20 21 7 14Z" fill="#5fae3c"/><path d="M7 14 20 21V35L7 28Z" fill="#8c5b34"/><path d="M33 14 20 21V35L33 28Z" fill="#6b4226"/><path d="M7 14 20 21v4.5L7 18.5ZM33 14 20 21v4.5L33 18.5Z" fill="#4c9130"/><path d="M12 24.5h3v3h-3ZM25 28h3v3h-3ZM16 29h2.5v2.5H16Z" fill="#a8744a"/><path d="M15 10.5h3v2h-3ZM23 15.5h3v2h-3Z" fill="#7cc653"/>', false),
  // Terraria: un pino de píxeles bajo el sol
  terraria: card('#3d7fc4', '<circle cx="30" cy="11" r="5" fill="#ffd35c"/><path d="M0 27.5Q9 24 20 27.5T40 26V31a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9Z" fill="#4fa84a"/><rect x="18" y="23" width="4" height="8" fill="#8a5a2b"/><rect x="10" y="19" width="20" height="4" fill="#2f8f3a"/><rect x="13" y="15" width="14" height="4" fill="#2f8f3a"/><rect x="16" y="11" width="8" height="4" fill="#2f8f3a"/><rect x="18" y="8" width="4" height="3" fill="#58c35c"/><rect x="13" y="15" width="14" height="1.4" fill="#58c35c"/><rect x="10" y="19" width="20" height="1.4" fill="#58c35c"/>', false),
  // Factorio: un engranaje oscuro sobre naranja
  factorio: card('#c8791f', `<g fill="#252525">${gearTeeth}<circle cx="20" cy="20" r="9.2"/></g><circle cx="20" cy="20" r="3.6" fill="#c8791f"/><circle cx="20" cy="20" r="6.2" fill="none" stroke="#c8791f" stroke-width="1.2" opacity=".6"/>`),
  // Valheim: una runa tallada
  valheim: card('#38506d', '<path d="M15 8v24M15 13.5l11 6.5-11 6.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="square" stroke-linejoin="miter"/><path d="M26 8v7" fill="none" stroke="#9fb6d3" stroke-width="2.2" stroke-linecap="square"/>'),
  // Don't Starve Together: una hoguera
  dst: card('#5a2d3a', '<path d="M20 6.5C23.5 12 28 15 28 21.5a8 8 0 0 1-16 0C12 17.5 14.6 15.4 16 11.6c1.2 1.9 2.2 2.9 3.2 3.2.5-3.2-.4-5.7.8-8.3Z" fill="#ff9f1c"/><path d="M20 17c2 2.6 4.6 4.2 4.6 7.2a4.6 4.6 0 0 1-9.2 0c0-2.2 1.4-3.4 2.4-5 .8 1 1.4 1.5 2.2 1.7Z" fill="#ffd166"/><rect x="7" y="29" width="26" height="4.2" rx="2.1" transform="rotate(-9 20 31)" fill="#8a5a2b"/><rect x="7" y="29" width="26" height="4.2" rx="2.1" transform="rotate(9 20 31)" fill="#a8743c"/>'),
  // Palworld: un bicho de orejas puntiagudas
  palworld: card('#2d8cf0', '<path d="M10.5 18 11 6.8 19 12.2Z" fill="#fff"/><path d="M29.5 18 29 6.8 21 12.2Z" fill="#fff"/><path d="M12.2 15.5 12.4 10l4 2.8Z" fill="#ffb3c7"/><path d="M27.8 15.5 27.6 10l-4 2.8Z" fill="#ffb3c7"/><ellipse cx="20" cy="22.5" rx="11.5" ry="10" fill="#fff"/><circle cx="15.6" cy="22" r="2" fill="#1b2a4a"/><circle cx="24.4" cy="22" r="2" fill="#1b2a4a"/><circle cx="16.2" cy="21.3" r=".7" fill="#fff"/><circle cx="25" cy="21.3" r=".7" fill="#fff"/><path d="M18.6 25.4h2.8l-1.4 1.6Z" fill="#e0607e"/><circle cx="12.6" cy="25.4" r="1.7" fill="#ffb3c7"/><circle cx="27.4" cy="25.4" r="1.7" fill="#ffb3c7"/>', false),
  // Rust: un hacha
  rust: card('#8f2f1e', '<path d="M10.5 32.5 25 16" fill="none" stroke="#e3c79b" stroke-width="3.4" stroke-linecap="round"/><path d="M21.5 12.6C25 9.4 30 8.2 33.4 9.4c1.2 5.4-.4 10.6-4.6 13.8l-3.4-3.2c1.2-1.2 1.4-2.8.6-4.4-1.4.2-2.6-.2-3.6-1Z" fill="#d3dae2"/><path d="M33.4 9.4c1.2 5.4-.4 10.6-4.6 13.8" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><path d="M21.5 12.6 25.4 16.2" stroke="#8f9aa6" stroke-width="1.6" stroke-linecap="round"/>'),
  // Counter-Strike, Garry's Mod, TF2…: una mira
  source: card('#d8801e', '<circle cx="20" cy="20" r="9.5" fill="none" stroke="#fff" stroke-width="2.6"/><path d="M20 5.5v8M20 26.5v8M5.5 20h8M26.5 20h8" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><circle cx="20" cy="20" r="2.2" fill="#fff"/>'),
  // Stardew Valley: un brote en la tierra
  stardew: card('#4f9d5d', '<path d="M0 28Q20 23.5 40 28V31a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9Z" fill="#8a5a2b"/><path d="M20 28V19" stroke="#2f6b3a" stroke-width="2.6" stroke-linecap="round"/><path d="M19.4 21.5C12.2 22 9.4 17.4 9.6 12.4 16.6 12 20 15.6 19.4 21.5Z" fill="#b9f27c"/><path d="M20.8 18.4C21 11.6 25.4 8.4 31 8.6 31.6 15 27.4 19.4 20.8 18.4Z" fill="#8ee05a"/><path d="M12 14.6 17 19M23.4 15 28 10.6" stroke="#4f9d5d" stroke-width="1.2" stroke-linecap="round"/>', false),
  // OpenTTD: la cabeza de un tren sobre sus vías
  openttd: card('#2a6f97', '<path d="M7 33.5h26M10 31v5M16 31v5M24 31v5M30 31v5" stroke="#0f3a52" stroke-width="2" stroke-linecap="round"/><rect x="11" y="8" width="18" height="21" rx="5.5" fill="#f3f4f6"/><rect x="14.2" y="11.4" width="11.6" height="8" rx="2.2" fill="#2a6f97"/><path d="M11 22.4h18" stroke="#cbd5e1" stroke-width="1.4"/><circle cx="15.4" cy="25.6" r="2" fill="#ffd166"/><circle cx="24.6" cy="25.6" r="2" fill="#ffd166"/><rect x="17.6" y="5" width="4.8" height="3.4" rx="1.4" fill="#f3f4f6"/>', false),
  // Starbound: una estrella con su órbita
  starbound: card('#3b2a7a', '<ellipse cx="20" cy="20" rx="15.5" ry="5.6" transform="rotate(-28 20 20)" fill="none" stroke="#8f7dff" stroke-width="2"/><path d="M20 6l3.4 10.6L34 20l-10.6 3.4L20 34l-3.4-10.6L6 20l10.6-3.4Z" fill="#ffe08a"/><path d="M13.4 22.6a15.5 5.6-28 0 0 13.2-5.2" fill="none" stroke="#8f7dff" stroke-width="2" stroke-linecap="round"/><circle cx="31.5" cy="9" r="1.4" fill="#fff"/><circle cx="9" cy="31.5" r="1" fill="#fff"/>', false),
  // Mindustry: una pieza hexagonal con su núcleo
  mindustry: card('#3f4d59', '<path d="M20 7.5 30.8 13.75v12.5L20 32.5 9.2 26.25v-12.5Z" fill="#ffc94d"/><path d="M20 7.5 30.8 13.75 20 20 9.2 13.75Z" fill="#ffe08a"/><rect x="16" y="16" width="8" height="8" rx="1.6" fill="#3f4d59"/><path d="M20 20v12.5" stroke="#d9a21f" stroke-width="1.4"/>'),
  // Project Zomboid: una calavera
  zomboid: card('#4a5a34', '<path d="M20 6.5c-7.6 0-11 5.6-11 11 0 4 2 6.4 4.2 7.6V31h13.6v-5.9c2.2-1.2 4.2-3.6 4.2-7.6 0-5.4-3.4-11-11-11Z" fill="#e9eadf"/><circle cx="15.4" cy="18.6" r="3.2" fill="#2c3520"/><circle cx="24.6" cy="18.6" r="3.2" fill="#2c3520"/><path d="M20 21.8l-1.8 3.6h3.6Z" fill="#2c3520"/><path d="M16.6 27.4v3M20 27.4v3M23.4 27.4v3" stroke="#2c3520" stroke-width="1.3" stroke-linecap="round"/>', false),
  // Cualquier otro juego: un mando
  other: card('#4b5563', '<path d="M12.4 13.5h15.2a6.2 6.2 0 0 1 6.1 5.3l1 7.2a3.3 3.3 0 0 1-5.8 2.5l-2.6-3.3H13.7l-2.6 3.3A3.3 3.3 0 0 1 5.3 26l1-7.2a6.2 6.2 0 0 1 6.1-5.3Z" fill="#e5e7eb"/><path d="M13.2 17.4v5.6M10.4 20.2H16" stroke="#4b5563" stroke-width="2.4" stroke-linecap="round"/><circle cx="26.2" cy="18.8" r="1.9" fill="#4b5563"/><circle cx="30" cy="21.8" r="1.9" fill="#4b5563"/>', false)
}

export const GAME_ICON_IDS = Object.freeze(Object.keys(T))

export function gameIcon(id, size = 40) {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="gico" width="${size}" height="${size}" viewBox="0 0 40 40" aria-hidden="true">${Object.hasOwn(T, id) ? T[id] : T.other}</svg>`
  return t.content.firstChild
}
