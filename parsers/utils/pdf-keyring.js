'use strict'
/**
 * parsers/utils/pdf-keyring.js — descifra un PDF probando un llavero de claves.
 *
 * Los bancos y emisores dominicanos protegen los PDF con una clave por emisor
 * (cédula del titular, RNC, etc.). El llavero es `PDF_PASSWORDS` (lista
 * separada por comas) más la `PDF_PWD` histórica. Nunca se devuelve ni se loguea
 * qué clave abrió el archivo: sólo su posición en el llavero.
 *
 * Opera sobre BUFFERS, no sobre rutas del llamador: escribe a un directorio
 * temporal 0700 propio, y lo borra siempre. Las claves no vacías se pasan a
 * qpdf por `--password-file`, no por `--password=`, para que no queden en la
 * línea de comandos (visible en `ps` a cualquier usuario del contenedor).
 */

const { execFileSync } = require('child_process')
const crypto = require('crypto')
const fs     = require('fs')
const os     = require('os')
const path   = require('path')

const config = require('../../config')

const QPDF_TIMEOUT_MS = 30_000
const MAX_BUFFER      = 20 * 1024 * 1024
const EXEC = { stdio: 'ignore', timeout: QPDF_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER }

/** Llavero vigente, sin duplicados ni vacíos. Se lee en cada llamada (rotación en caliente). */
function keyring() {
  const fromList = String(config.PDF_PASSWORDS || '').split(',').map(s => s.trim()).filter(Boolean)
  const single   = config.PDF_PWD ? [config.PDF_PWD] : []
  return [...new Set([...fromList, ...single])]
}

function isTimeout(e) {
  return !!e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGKILL')
}

/** Heurística barata: un PDF cifrado declara `/Encrypt` en su trailer. */
function looksEncrypted(buffer) {
  return buffer.includes('/Encrypt')
}

/** Exit code de qpdf, o `null` si no se pudo determinar. */
function qpdfStatus(args) {
  try {
    execFileSync('qpdf', args, EXEC)
    return 0
  } catch (e) {
    if (isTimeout(e)) { const err = new Error('qpdf timeout'); err.code = 'PDF_DECRYPT_TIMEOUT'; throw err }
    if (e && e.code === 'ENOENT') throw e // qpdf no instalado: bug de despliegue, no del archivo
    return typeof e.status === 'number' ? e.status : null
  }
}

/**
 * @param {Buffer} buffer
 * @returns {{ encrypted: false, data: Buffer }
 *         | { encrypted: true, data: Buffer, keyIndex: number | null }
 *         | { encrypted: true, data: null, tried: number }}
 *   `keyIndex` es `null` cuando el PDF se abre con clave vacía (sólo cifrado de
 *   propietario); `data: null` = hay clave y ninguna del llavero la abre.
 */
function decryptWithKeyring(buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-keyring-'))
  try { fs.chmodSync(dir, 0o700) } catch { /* mkdtemp ya es 0700 */ }
  const inFile  = path.join(dir, 'in.pdf')
  const outFile = path.join(dir, 'out.pdf')
  fs.writeFileSync(inFile, buffer, { mode: 0o600 })

  try {
    // Sin clave: 2 = no está cifrado; 3 = cifrado pero abre con clave vacía; 0 = pide clave.
    const base = qpdfStatus(['--password=', '--requires-password', inFile])
    if (base === 2 || base === null) return { encrypted: false, data: buffer }

    const decryptWith = (pwArgs) => {
      execFileSync('qpdf', [...pwArgs, '--warning-exit-0', '--decrypt', inFile, outFile], EXEC)
      return fs.readFileSync(outFile)
    }

    if (base === 3) return { encrypted: true, data: decryptWith(['--password=']), keyIndex: null }

    const keys = keyring()
    for (let i = 0; i < keys.length; i++) {
      const pwFile = path.join(dir, `pw-${i}`)
      fs.writeFileSync(pwFile, keys[i], { mode: 0o600 })
      const st = qpdfStatus([`--password-file=${pwFile}`, '--requires-password', inFile])
      if (st === 3) return { encrypted: true, data: decryptWith([`--password-file=${pwFile}`]), keyIndex: i }
    }
    return { encrypted: true, data: null, tried: keys.length }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

module.exports = { decryptWithKeyring, looksEncrypted, keyring }
