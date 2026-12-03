'use strict'
// Las variables HUMBLECHAT_* son para las PRUEBAS (anulan la actualización obligatoria, redirigen la actualización, ponen una llave de
// sala, apagan el sandbox…). En la aplicación instalada se ignoran: quien lanza el programa no debería poder cambiarle el comportamiento
// por el entorno (un lanzador o un acceso directo ajeno). Las compilaciones de PRUEBA (las del CI, que se ejecutan con esas variables) llevan
// un archivo `testbuild.flag` en `resources/`; las que se publican, nunca. Es una barrera de profundidad: quien controla el entorno de la
// persona ya puede ejecutar cosas como ella.
const fs = require('fs')
const path = require('path')

const KEEP = new Set(['HUMBLECHAT_JAVA']) // la única pensada para la persona: qué Java usar con sus servidores de juego

function isTestBuild(resourcesPath) {
  try { return !!resourcesPath && fs.existsSync(path.join(resourcesPath, 'testbuild.flag')) } catch { return false }
}

/** Borra de `env` las HUMBLECHAT_* que no vale usar (aplicación empaquetada y que no es de pruebas). Devuelve los nombres borrados. */
function scrub(env, { packaged, testBuild }) {
  const removed = []
  if (!packaged || testBuild) return removed
  for (const k of Object.keys(env)) {
    if (/^HUMBLECHAT_/i.test(k) && !KEEP.has(k.toUpperCase())) { delete env[k]; removed.push(k) }
  }
  return removed
}

/** Se llama lo primero de todo en main.js, antes de que nada lea el entorno ni se cree un proceso hijo. */
function guard(app, env = process.env) {
  return scrub(env, { packaged: app.isPackaged, testBuild: isTestBuild(process.resourcesPath) })
}

module.exports = { scrub, guard, isTestBuild, KEEP }
