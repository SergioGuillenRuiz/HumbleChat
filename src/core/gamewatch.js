'use strict'
// Avisar UNA vez cuando aparece un servidor de juego conocido en este equipo («he visto tu servidor de Minecraft: ¿lo compartes con la sala?»).
// Sin Electron ni red: recibe cómo detectar y qué hacer al encontrar uno, para poder probarlo.
//  · Un juego se avisa una sola vez mientras siga abierto; si se cierra y se vuelve a abrir, vuelve a avisar.
//  · Si ya lo estás compartiendo cuando aparece, no se avisa (y tampoco después de que lo dejes de compartir a propósito).
//  · Si no se puede alcanzar desde este equipo (el servidor solo escucha en una IP de la red) no se avisa: compartirlo no serviría.
class GameWatch {
  /**
   * @param {{detect: () => Promise<{games: Array<{id:string, port:number, reachable:boolean, shared:boolean}>}>, onFound: (g:any) => void}} o
   */
  constructor({ detect, onFound }) {
    this.detect = detect
    this.onFound = onFound
    this.seen = new Set()
    this.busy = false
  }

  /** Una pasada. Nunca lanza. Devuelve cuántos avisos nuevos ha dado. */
  async tick() {
    if (this.busy) return 0
    this.busy = true
    try {
      const { games } = await this.detect()
      const key = (g) => `${g.id}:${g.port}`
      const live = new Set(games.map(key))
      for (const k of [...this.seen]) if (!live.has(k)) this.seen.delete(k)
      let n = 0
      for (const g of games) {
        const k = key(g)
        if (this.seen.has(k)) continue
        this.seen.add(k)
        if (g.reachable && !g.shared) { n++; try { this.onFound(g) } catch { /* un fallo del aviso no puede parar la vigilancia */ } }
      }
      return n
    } catch { return 0 } finally { this.busy = false }
  }
}

module.exports = { GameWatch }
