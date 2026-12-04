'use strict'
// Buscar un Java para los servidores que son un .jar (sin Electron). Aquí solo se BUSCA (en el equipo y en la carpeta del Java que Pchat instala él
// mismo cuando la persona pide la instalación automática: src/core/gameinstall.js); si no hay, se lo dice a la persona (gamehost.js). Se prefiere el Java más NUEVO que haya: los servidores viejos
// funcionan con uno nuevo, pero no al revés.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const exe = (platform) => (platform === 'win32' ? 'java.exe' : 'java')

/** Versión principal de la salida de `java -version` (8, 11, 17, 21…); null si no se entiende. */
function parseJavaMajor(text) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(String(text || ''))
  if (!m) return null
  const a = Number(m[1])
  return a === 1 ? Number(m[2]) || null : a // «1.8.0_402» es Java 8
}

/** Pregunta a un ejecutable de Java qué versión es (null si no es Java o no arranca). */
function probeJava(file, { run = execFile, timeoutMs = 8000, env } = {}) {
  return new Promise((resolve) => {
    try {
      // con el MISMO entorno con el que luego se lanzará el servidor: si «java» se busca por el PATH, tiene que servir el mismo PATH
      run(file, ['-version'], { timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
        const major = parseJavaMajor(`${stderr || ''}\n${stdout || ''}`)
        resolve(err && !major ? null : major)
      })
    } catch { resolve(null) }
  })
}

/** Carpetas donde los instaladores de Java suelen dejarlo (un `bin/java` dentro de cada subcarpeta). */
function systemJavaDirs(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean)
    return roots.flatMap((r) => ['Java', 'Eclipse Adoptium', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft'].map((n) => path.join(r, n)))
  }
  return ['/usr/lib/jvm', '/usr/java', '/opt/java', '/opt/jdk', path.join(os.homedir(), '.sdkman', 'candidates', 'java')]
}

function javasIn(dir, platform) {
  const out = []
  let names = []
  try { names = fs.readdirSync(dir) } catch { return out }
  for (const n of names.slice(0, 40)) {
    for (const rel of [['bin', exe(platform)], ['Contents', 'Home', 'bin', exe(platform)]]) {
      const f = path.join(dir, n, ...rel)
      if (fs.existsSync(f)) out.push(f)
    }
  }
  return out
}

/**
 * Busca el Java más nuevo (de al menos `minMajor`) que haya en el equipo. Orden de búsqueda: el que fija el entorno (HUMBLECHAT_JAVA),
 * `JAVA_HOME`, `java` del PATH y las carpetas habituales del sistema (más `extraDirs`: donde Pchat deja el Java que él mismo instala).
 * @returns {Promise<{file:string, major:number, source:string}|null>}
 */
async function findJava(minMajor = 8, { env = process.env, platform = process.platform, probe = (f) => probeJava(f, { env }), dirs, extraDirs = [] } = {}) {
  const cands = []
  if (env.HUMBLECHAT_JAVA) cands.push({ file: env.HUMBLECHAT_JAVA, source: 'env' })
  if (env.JAVA_HOME) cands.push({ file: path.join(env.JAVA_HOME, 'bin', exe(platform)), source: 'JAVA_HOME' })
  cands.push({ file: exe(platform), source: 'PATH' })
  for (const d of [...(dirs || systemJavaDirs(platform, env)), ...extraDirs]) for (const f of javasIn(d, platform)) cands.push({ file: f, source: 'sistema' })
  const seen = new Set()
  const list = cands.filter((c) => !seen.has(c.file) && seen.add(c.file)).slice(0, 12)
  const got = await Promise.all(list.map(async (c) => ({ ...c, major: await probe(c.file) })))
  const ok = got.filter((c) => c.major && c.major >= minMajor)
  if (env.HUMBLECHAT_JAVA && ok[0]?.source === 'env') return { file: ok[0].file, major: ok[0].major, source: 'env' } // lo que se fija a mano manda
  ok.sort((a, b) => b.major - a.major)
  return ok[0] ? { file: ok[0].file, major: ok[0].major, source: ok[0].source } : null
}

module.exports = { parseJavaMajor, probeJava, findJava, systemJavaDirs }
