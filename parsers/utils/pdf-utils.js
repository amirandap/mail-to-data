'use strict'
/**
 * parsers/utils/pdf-utils.js
 * Thin wrappers around pdftotext / qpdf shell tools.
 *
 * No side effects at import time: configuration comes from ../../config
 * (the only module that loads dotenv), so `require('parsers')` never boots
 * the server's environment handling on its own.
 */

const { execFileSync } = require('child_process')
const fs   = require('fs')
const os   = require('os')
const path = require('path')

const config    = require('../../config')
const { round2 } = require('../../money')

// Every external binary call is bounded: Node is single-threaded, so a poppler
// process that hangs on a malformed PDF would otherwise freeze the whole
// service (including /health) forever.
const PDFTOTEXT_TIMEOUT_MS = 30_000
const QPDF_TIMEOUT_MS      = 30_000
const MAX_BUFFER           = 20 * 1024 * 1024

const EXEC_OPTS = {
  timeout:    PDFTOTEXT_TIMEOUT_MS,
  maxBuffer:  MAX_BUFFER,
  killSignal: 'SIGKILL',
}

/**
 * Build an error that routes are allowed to surface verbatim to the caller.
 * @param {string} message
 * @param {number} status
 * @param {string} code
 */
function userError(message, status, code) {
  const err = new Error(message)
  err.status = status
  err.statusCode = status
  err.expose = true
  err.code = code
  return err
}

/** True when execFileSync failed because we killed it on timeout. */
function isTimeout(e) {
  return e && (e.code === 'ETIMEDOUT' || e.killed === true || e.signal === 'SIGKILL')
}

/** Extract text using pdftotext -layout (preserves column alignment). */
function pdfToTextLayout(filePath) {
  try {
    return execFileSync(
      'pdftotext', ['-upw', config.PDF_PWD, '-layout', filePath, '-'],
      EXEC_OPTS
    ).toString()
  } catch (e) {
    if (isTimeout(e)) throw userError('PDF timed out during text extraction', 422, 'PDF_EXTRACT_TIMEOUT')
    throw e
  }
}

/** Extract text using pdftotext without layout mode (reading order). */
function pdfToTextRaw(filePath) {
  try {
    return execFileSync(
      'pdftotext', ['-upw', config.PDF_PWD, filePath, '-'],
      EXEC_OPTS
    ).toString()
  } catch (e) {
    if (isTimeout(e)) throw userError('PDF timed out during text extraction', 422, 'PDF_EXTRACT_TIMEOUT')
    throw e
  }
}

/** Extract both layout and raw text in one call. */
function pdfToText(filePath) {
  return {
    layout: pdfToTextLayout(filePath),
    raw:    pdfToTextRaw(filePath),
  }
}

/**
 * Decrypt a password-protected PDF in-place using qpdf.
 * No-op when the file is not password-protected.
 *
 * Exit codes of `qpdf --password=X --requires-password FILE`:
 *   0 → a password IS required and X is NOT it  → wrong/missing PDF_PWD
 *   2 → the file is not encrypted               → nothing to do
 *   3 → a password is required and X works      → decrypt in place
 *
 * @throws {Error} tagged `{ status: 400, expose: true, code: 'PDF_PASSWORD' }`
 *   when the PDF is encrypted and PDF_PWD does not open it — so the caller
 *   gets "PDF protegido: contraseña incorrecta" instead of the misleading
 *   downstream "No transactions parsed".
 */
function decryptPdf(filePath, password = config.PDF_PWD) {
  // La clave va en un archivo 0600: en argv la ve cualquiera que liste procesos.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-pw-'))
  try {
    const pwFile = path.join(dir, 'pw')
    fs.writeFileSync(pwFile, String(password || ''), { mode: 0o600 })
    decryptWithPasswordFile(filePath, pwFile, Boolean(password))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function decryptWithPasswordFile(filePath, pwFile, hasPassword) {
  const passwordArg = `--password-file=${pwFile}`
  let status

  try {
    execFileSync(
      'qpdf', [passwordArg, '--requires-password', filePath],
      { stdio: 'ignore', timeout: QPDF_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER }
    )
    status = 0
  } catch (e) {
    if (isTimeout(e)) throw userError('PDF timed out while checking encryption', 422, 'PDF_DECRYPT_TIMEOUT')
    if (e && e.code === 'ENOENT') throw e // qpdf not installed — a real deployment bug
    status = typeof e.status === 'number' ? e.status : null
  }

  // Not encrypted (also the bucket qpdf uses for "file is broken" — in that
  // case pdftotext fails right after with its own, more specific error).
  if (status === 2 || status === null) return

  if (status === 0) {
    throw userError(
      hasPassword
        ? 'PDF protegido: contraseña incorrecta'
        : 'PDF protegido: se requiere contraseña (configure PDF_PWD)',
      400,
      'PDF_PASSWORD'
    )
  }

  // status === 3 → the supplied password opens it; rewrite the file decrypted.
  const tmp = filePath + '.tmp'
  try {
    execFileSync(
      'qpdf', [passwordArg, '--warning-exit-0', '--decrypt', filePath, tmp],
      { stdio: 'ignore', timeout: QPDF_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER }
    )
    fs.renameSync(tmp, filePath)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    if (isTimeout(e)) throw userError('PDF timed out while decrypting', 422, 'PDF_DECRYPT_TIMEOUT')
    throw userError('PDF protegido: no se pudo descifrar', 400, 'PDF_PASSWORD')
  }
}

/**
 * Given a transaction date string "dd/mm" (no year) and a statement cutoff
 * date like "25/11/2025", infer the full year.
 * Transactions in a later month than the cutoff belong to the previous year.
 *
 * @param {string} ddmm       - "dd/mm"
 * @param {string} cutoffDate - statement cutoff, "dd/mm/yyyy"
 * @returns {string|null} "dd/mm/yyyy", or **null** when `cutoffDate` is missing
 *   or unparseable. It used to fall back to the hardcoded year '2024', which
 *   silently mis-dated an entire statement whenever the bank changed its
 *   header layout. Callers MUST handle null (skip the row / fail loudly)
 *   rather than assume a year.
 */
function expandDate(ddmm, cutoffDate) {
  const [, , cM, cY] = (cutoffDate || '').match(/(\d{2})\/(\d{2})\/(\d{4})/) || []
  if (!cY) return null
  const [dd, mm] = String(ddmm || '').split('/')
  if (!dd || !mm) return null
  const year = parseInt(mm, 10) > parseInt(cM, 10) ? String(parseInt(cY, 10) - 1) : cY
  return `${dd}/${mm}/${year}`
}

// Re-exported from the shared money module so the rounding rule lives in one
// place; kept on this module's surface because several parsers import it here.
module.exports = { pdfToText, pdfToTextLayout, pdfToTextRaw, decryptPdf, expandDate, round2 }
