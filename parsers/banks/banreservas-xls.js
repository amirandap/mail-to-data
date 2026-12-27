'use strict'
/**
 * parsers/banks/banreservas-xls.js
 *
 * Parses Banreservas "MovimientosDeCuenta" XLS/XLSX files.
 * Extracts: account number, banco, and transaction rows.
 *
 * detect(filePath) → boolean   ← by CONTENT, not by extension
 * parse(filePath, fileName) → { rows[], banco, cuenta, warnings }
 */

const fs = require('node:fs')
const zlib = require('node:zlib')
const XLSX = require('xlsx')
const { bankId } = require('../../banks')
const { parseMonto, toUsDate, deriveTipo, normalizeConcepto } = require('../utils/common')

const BANCO = bankId('Banreservas')

/** Excel cell (Date object or string) → DD/MM/YYYY, or '' when unrecognized. */
function toLatinDate(val) {
  if (!val) return ''
  if (val instanceof Date) {
    const d = String(val.getDate()).padStart(2, '0')
    const m = String(val.getMonth() + 1).padStart(2, '0')
    const y = val.getFullYear()
    return `${d}/${m}/${y}`
  }
  const s = String(val).trim()
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s)) return s
  return s
}

// Muy por encima de cualquier export real de movimientos.
const MAX_SHEET_ROWS = 50_000
const MAX_SHEET_COLS = 256
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

function tooLarge() {
  return Object.assign(new Error('El libro de Excel es demasiado grande o está dañado'), {
    code: 'XLS_TOO_LARGE', status: 422, statusCode: 422, expose: true,
  })
}

/**
 * Un .xlsx es un ZIP: se infla cada entrada con tope antes de dárselo a
 * SheetJS, que no tiene ninguno. No se confía en los tamaños declarados. Un
 * .xls (BIFF) no es ZIP y pasa de largo.
 */
function assertZipSize(buf) {
  if (buf.length < 4 || buf.toString('latin1', 0, 2) !== 'PK') return
  try {
    const end = buf.lastIndexOf('PK\x05\x06', undefined, 'latin1')
    let entry = buf.readUInt32LE(end + 16)
    let remaining = MAX_UNCOMPRESSED_BYTES
    for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
      const local = buf.readUInt32LE(entry + 42)
      const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const size = buf.readUInt16LE(entry + 10) === 8
        ? zlib.inflateRawSync(buf.subarray(data), { maxOutputLength: remaining + 1 }).length
        : buf.readUInt32LE(entry + 20)
      remaining -= size
      if (remaining < 0) throw tooLarge()
      entry += 46 + buf.readUInt16LE(entry + 28) + buf.readUInt16LE(entry + 30) + buf.readUInt16LE(entry + 32)
    }
  } catch {
    throw tooLarge()
  }
}

/** Read the first sheet as a matrix of raw cell values. */
function readSheetRows(filePath) {
  assertZipSize(fs.readFileSync(filePath))
  const wb = XLSX.readFile(filePath, { cellDates: true, raw: false, sheetRows: MAX_SHEET_ROWS + 1 })
  const ws = wb.Sheets[wb.SheetNames[0]]
  if (!ws) return []
  if (ws['!ref']) {
    const { e } = XLSX.utils.decode_range(ws['!ref'])
    if (e.r >= MAX_SHEET_ROWS || e.c >= MAX_SHEET_COLS) throw tooLarge()
  }
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
}

/**
 * Does this workbook actually look like a Banreservas movements export?
 *
 * This used to be `/\.(xls|xlsx)$/i.test(fileName)` — which answers "is this a
 * spreadsheet?", not "is this Banreservas?" — and nothing called it: the
 * dispatcher in detect.js handed EVERY .xlsx straight to `parse()`, which
 * stamped `banco: 'Banreservas'` on it unconditionally. Another bank's export
 * with columns in the same positions was imported whole under the wrong bank.
 *
 * The markers checked here are structural, not cosmetic: the "Número de cuenta"
 * label block above the table, and the "Fecha" header cell that anchors the
 * transaction rows. A workbook missing either cannot be parsed by `parse()`
 * anyway, so rejecting it costs nothing and lets the route answer 422.
 *
 * @param {string} filePath  Absolute path to the .xls/.xlsx file
 * @param {Array}  [sheetRows] Already-read matrix, to avoid re-reading the file
 * @returns {boolean}
 */
function detect(filePath, sheetRows) {
  let rows = sheetRows
  if (!rows) {
    try { rows = readSheetRows(filePath) } catch { return false }
  }
  if (!Array.isArray(rows) || !rows.length) return false

  // Search only the top of the sheet: these labels sit in the header block.
  const head = rows.slice(0, 40)
  const hasAccountLabel = head.some(r =>
    Array.isArray(r) && r.some(c => /n[úu]mero\s+de\s+cuenta/i.test(String(c || '')))
  )
  if (!hasAccountLabel) return false

  // The transaction table header: a row whose second cell is exactly "Fecha".
  const hasFechaHeader = rows.some(r => Array.isArray(r) && String(r[1]).trim() === 'Fecha')
  if (!hasFechaHeader) return false

  return true
}

/**
 * Parse a Banreservas XLS/XLSX file.
 * @param {string} filePath  Absolute path to file
 * @param {string} fileName  Original filename
 * @returns {{ rows: Array, banco: string, cuenta: string, warnings: Array }}
 */
function parse(filePath, fileName) {
  const sheetRows = readSheetRows(filePath)
  const warnings = []

  // Extract account number
  let cuenta = ''
  for (let i = 0; i < sheetRows.length; i++) {
    if (String(sheetRows[i][1]).includes('Número de cuenta')) {
      cuenta = String(sheetRows[i + 1]?.[1] || '').trim()
      break
    }
  }

  // Canonical bank id from banks.js — never a hand-written literal. This parser
  // is only reached for files `detect()` confirmed by content.
  const banco = BANCO

  // Find header row: row where col 1 === "Fecha"
  const headerIdx = sheetRows.findIndex(r => String(r[1]).trim() === 'Fecha')
  if (headerIdx === -1) return { rows: [], banco, cuenta, warnings }

  const rows = []

  for (let i = headerIdx + 1; i < sheetRows.length; i++) {
    const r = sheetRows[i]
    const raw = r[1]
    if (!raw || raw === '') continue

    const fecha = toLatinDate(raw)
    if (!/^\d{2}\/\d{2}\/\d{4}$/.test(fecha)) continue

    const descripcion = String(r[2] || '').trim()
    const debito = parseMonto(r[4])
    const credito = parseMonto(r[6])
    const balance = parseMonto(r[8])

    let monto
    if (credito !== null && credito !== 0) {
      monto = Math.abs(credito)
    } else if (debito !== null) {
      monto = -Math.abs(debito)
    } else {
      continue
    }

    const concepto = normalizeConcepto(descripcion)

    rows.push({
      fecha,
      fecha_us: toUsDate(fecha),
      concepto,
      monto,
      moneda: 'DOP',
      tarjeta_cuenta: cuenta,
      destino: descripcion,
      total: balance,
      tipo: deriveTipo({ monto, concepto }),
      banco,
    })
  }

  return { rows, banco, cuenta, warnings }
}

module.exports = { detect, parse, readSheetRows }
