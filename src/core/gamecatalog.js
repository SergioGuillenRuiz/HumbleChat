'use strict'
// Juegos con servidor propio que se reconocen por su puerto habitual. PURO (sin red ni Electron): lo usa «Jugar juntos» para ofrecer, sin
// que nadie tenga que saber qué es un puerto, compartir con un clic el servidor que la persona ya tiene abierto.
//
// Solo entran juegos cuyo servidor se alcanza con UN puerto (el habitual) y una dirección escrita a mano; lo demás se comparte desde
// «Avanzado». El reconocimiento es por número de puerto (no se mira qué programa lo abre): si otro programa usa ese puerto, la tarjeta
// le dará el nombre del juego, pero compartirlo sigue exigiendo el diálogo del sistema, que enseña el puerto.

// `files`: nombres de archivo que delatan el servidor de ese juego dentro de una carpeta (src/core/gameplan.js); `stop`: lo que se escribe en la
// consola del servidor para apagarlo guardando (sin él, se le manda una señal de terminar).
/** @type {ReadonlyArray<{id:string, name:string, port:number, protos:string[], tip?:string, files?:RegExp[], stop?:string}>} */
const GAMES = Object.freeze([
  { id: 'minecraft', name: 'Minecraft', port: 25565, protos: ['tcp'], stop: 'stop', tip: 'En Minecraft: Multijugador → Añadir servidor → pega la dirección.' },
  { id: 'terraria', name: 'Terraria', port: 7777, protos: ['tcp'], files: [/^TerrariaServer/i, /^start-tModLoaderServer/i], stop: 'exit', tip: 'En Terraria: Multijugador → Unirse por IP → escribe 127.0.0.1 y el puerto.' },
  { id: 'factorio', name: 'Factorio', port: 34197, protos: ['udp'], files: [/^factorio(\.exe)?$/i], tip: 'En Factorio: Multijugador → Conectar con dirección → pega la dirección.' },
  { id: 'valheim', name: 'Valheim', port: 2456, protos: ['udp'], files: [/^valheim_server/i], tip: 'Valheim usa también los puertos 2457 y 2458: si no entráis, compártelos desde «Avanzado».' },
  { id: 'dst', name: 'Don\'t Starve Together', port: 10999, protos: ['udp'], files: [/^dontstarve_dedicated_server/i] },
  { id: 'palworld', name: 'Palworld', port: 8211, protos: ['udp'], files: [/^PalServer/i] },
  { id: 'rust', name: 'Rust', port: 28015, protos: ['udp'], files: [/^RustDedicated/i] },
  { id: 'source', name: 'Servidor de Counter-Strike, Garry\'s Mod, Team Fortress…', port: 27015, protos: ['udp', 'tcp'], files: [/^srcds/i] },
  { id: 'stardew', name: 'Stardew Valley', port: 24642, protos: ['udp'] },
  { id: 'openttd', name: 'OpenTTD', port: 3979, protos: ['tcp', 'udp'], files: [/^openttd(\.exe)?$/i] },
  { id: 'starbound', name: 'Starbound', port: 21025, protos: ['tcp'], files: [/^starbound_server/i] },
  { id: 'mindustry', name: 'Mindustry', port: 6567, protos: ['tcp', 'udp'], files: [/^server-release\.jar$/i] },
  { id: 'zomboid', name: 'Project Zomboid', port: 16261, protos: ['udp'], files: [/^(ProjectZomboid|start-server)/i], tip: 'Project Zomboid usa también el puerto 16262: si no entráis, compártelo desde «Avanzado».' }
])

const isPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535

/**
 * Añade juegos al catálogo (solo pruebas: HUMBLECHAT_GAMES_EXTRA). Entradas inválidas se descartan en silencio.
 * @param {any} extra
 */
function withExtra(extra) {
  if (!Array.isArray(extra)) return GAMES
  const out = [...GAMES]
  for (const g of extra.slice(0, 16)) {
    if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !/^[a-z0-9-]{1,24}$/.test(g.id) || typeof g.name !== 'string' || !g.name || !isPort(g.port)) continue
    const protos = Array.isArray(g.protos) ? g.protos.filter((p) => p === 'tcp' || p === 'udp') : ['tcp']
    if (!protos.length || out.some((x) => x.id === g.id)) continue
    out.push({ id: g.id, name: g.name.slice(0, 60), port: g.port, protos })
  }
  return out
}

/**
 * Qué juegos hay funcionando según lo que escucha el equipo.
 * @param {Array<{proto:string, port:number, scope:'any'|'loopback'|'other'}>} listening
 * @param {ReadonlyArray<typeof GAMES[number]>} [catalog]
 * @returns {Array<{id:string, name:string, port:number, protos:string[], reachable:boolean, tip?:string}>}
 *   `protos` = solo los que de verdad escuchan; `reachable` = alguno acepta conexiones desde este mismo equipo (127.0.0.1): si el
 *   servidor solo escucha en una dirección concreta de la red local (server-ip), Pchat no puede llegar a él.
 */
function detectGames(listening, catalog = GAMES) {
  const out = []
  for (const g of catalog) {
    const found = (Array.isArray(listening) ? listening : []).filter((l) => l && l.port === g.port && g.protos.includes(l.proto))
    if (!found.length) continue
    const reachableFound = found.filter((l) => l.scope === 'any' || l.scope === 'loopback')
    const protos = [...new Set((reachableFound.length ? reachableFound : found).map((l) => l.proto))].sort((a, b) => g.protos.indexOf(a) - g.protos.indexOf(b))
    out.push({ id: g.id, name: g.name, port: g.port, protos, reachable: reachableFound.length > 0, ...(g.tip ? { tip: g.tip } : {}) })
  }
  return out
}

/** El juego conocido que usa ese puerto y protocolo (null si ninguno): sirve para decir «su servidor de Terraria» en un aviso (con el puerto cambiado no se reconoce y el aviso es genérico). */
const gameByPort = (port, proto) => GAMES.find((g) => g.port === port && g.protos.includes(proto)) || null

module.exports = { GAMES, withExtra, detectGames, gameByPort }
