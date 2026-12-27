'use strict'
/**
 * parsers/banks/popular-csv.js
 * Parsers for Banco Popular Dominicano CSV exports.
 *
 * Two formats are supported:
 *   1. parseBancoPopular177 — "Cuenta 177" / savings exports
 *        Header row starts with "Fecha Posteo"
 *   2. parseMovimientos — "MovimientosDeCuenta" exports
 *        Header row starts with "Fecha,"
 *
 * detect(content) returns the appropriate parser function, or null when the
 * content matches neither shape.
 *
 * Both parsers return an ARRAY of rows (the shape pipeline.js expects) with a
 * `warnings` property attached to the array — extra properties on an array are
 * invisible to iteration, `JSON.stringify`, `.map` and `.length`, so callers
 * that only want rows are unaffected, while routes can read `rows.warnings`.
 */

const { parseMonto, toUsDate, deriveTipo, normalizeConcepto, warn } = require('../utils/common')
const {
  parseCsvLine,
  signFromBalance,
  signFromKeyword,
  extractBanco,
} = require('../utils/csv-utils')

/** Attach `warnings` to a rows array without making it look like a row. */
function withWarnings(rows, warnings) {
  Object.defineProperty(rows, 'warnings', {
    value: warnings, enumerable: false, writable: true, configurable: true,
  })
  return rows
}

// ── Parser 1: Banco Popular "Cuenta 177" / savings CSV ───────────────────────

function parseBancoPopular177(content, fileName) {
  const lines = content.split('\n').map(l => l.trim())
  const warnings = []

  const headerIdx = lines.findIndex(l => l.startsWith('Fecha Posteo'))
  if (headerIdx === -1) return withWarnings([], warnings)

  const headers    = parseCsvLine(lines[headerIdx]).map(h => h.trim().toLowerCase())
  const hasBalance = headers.some(h => h.startsWith('balance'))

  const banco  = extractBanco(lines.slice(0, headerIdx))
  const cuenta = (() => {
    const cl = lines.slice(0, headerIdx).find(l => l.startsWith('Cuenta:'))
    return cl ? cl.replace('Cuenta:', '').trim() : ''
  })()

  // First pass: collect raw rows (amounts are always positive in the export)
  const rawRows = []
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line || line.startsWith('Fecha')) continue
    const f = parseCsvLine(line)
    if (f.length < 3) continue
    const fecha = f[0]
    if (!/^\d{2}\/\d{2}\/\d{4}$/.test(fecha)) continue

    const concepto = f[1] || ''
    const montoAbs = parseMonto(f[2])
    const balance  = hasBalance ? parseMonto(f[3]) : null
    const destino  = hasBalance ? (f[6] || f[5] || '').trim() : (f[5] || f[4] || '').trim()

    rawRows.push({ fecha, concepto, montoAbs, balance, destino })
  }

  // Second pass: apply sign.
  //
  // The balance-delta comparison must be made against the row that physically
  // PRECEDES this one in the file — which is `rawRows[i - 1]`, whether or not
  // that row's own amount was readable. The old code mapped over the FILTERED
  // array while indexing the UNFILTERED one, so the two sides disagreed by the
  // number of dropped rows: a single unreadable amount made every later row
  // compare its balance against the wrong row, the delta stopped matching, and
  // the row fell through to the `sign = 1` default — a debit booked as income.
  //
  // Both sides now index `rawRows` consistently. That also RECOVERS the sign in
  // exactly the case that used to break it: an unreadable amount still leaves a
  // readable balance behind it, so the chain the delta walks is intact.
  let undetermined = 0
  const rows = []

  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i]
    if (r.montoAbs === null) continue           // no amount → no row
    const prev = i > 0 ? rawRows[i - 1] : null

    // Exports can group credits and debits instead of listing transactions in
    // balance order. The bank's explicit direction wins over an incidental
    // delta between adjacent rows; use balances only for unlabelled rows.
    let sign = signFromKeyword(r.concepto)
    let metodo = sign !== null ? 'keyword' : null

    if (sign === null && hasBalance && r.balance !== null && prev && prev.balance !== null) {
      sign = signFromBalance(r.montoAbs, prev.balance, r.balance)
      if (sign !== null) metodo = 'balance'
    }

    // NO default. There used to be `sign = 1` ("credit") here, which is the
    // wrong side of the ledger to guess on: on a bank account most rows that
    // neither the balance delta nor the keyword table recognize are debits, so
    // the fallback systematically inflated income. Note the balance method
    // needs a predecessor, so the FIRST row of every file lands here — which is
    // precisely why guessing was expensive.
    //
    // Instead, the amount is kept UNSIGNED (absolute value) and the row carries
    // `signo_indeterminado: true` with `tipo: null`. That pair is the contract:
    // the magnitude is trustworthy, the direction is not, and the row must not
    // be summed into a balance until a human resolves it.
    const signoIndeterminado = sign === null
    if (signoIndeterminado) {
      undetermined++
      sign = 1
    }

    const monto    = sign * r.montoAbs
    const concepto = normalizeConcepto(
      (r.destino && r.destino.trim()) ? r.destino.trim() : r.concepto
    )

    rows.push({
      fecha:          r.fecha,
      fecha_us:       toUsDate(r.fecha),
      concepto,
      monto,
      moneda:         'DOP',
      tarjeta_cuenta: cuenta,
      destino:        r.destino,
      total:          r.balance,
      banco,
      tipo:           signoIndeterminado ? null : deriveTipo({ monto, concepto }),
      ...(signoIndeterminado
        ? { signo_indeterminado: true, metodo_signo: null }
        : { metodo_signo: metodo }),
    })
  }

  if (undetermined) {
    warnings.push(warn(
      'SIGN_UNDETERMINED',
      `${undetermined} de ${rows.length} filas sin signo determinable (ni delta de balance ni palabra clave); ` +
      `montos dejados sin signo y marcados con signo_indeterminado=true`
    ))
  }

  return withWarnings(rows, warnings)
}

// ── Parser 2: MovimientosDeCuenta CSV ─────────────────────────────────────────
// Columns: Fecha, Descripción, Débito (negative), Crédito (positive), Balance

function parseMovimientos(content, fileName) {
  const lines = content.split('\n').map(l => l.trim())
  const warnings = []

  const headerIdx = lines.findIndex(l => /^Fecha,/.test(l))
  if (headerIdx === -1) return withWarnings([], warnings)

  const bancoFromHeader = extractBanco(lines.slice(0, headerIdx))
  const cuenta = (() => {
    const cl = lines.slice(0, headerIdx).find(l => /^[A-Za-z].*?,\d{9,}/.test(l))
    return cl ? parseCsvLine(cl)[1] || '' : ''
  })()
  // This header shape carries no bank name — leave banco null (not a fallback
  // string) so callers/pipeline.js can fall through to a forced template's
  // declared `banco` (see templates/banreservas-movimientos.json) instead of
  // silently mislabeling the bank.
  const banco = bancoFromHeader || null

  const rows = []
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const f = parseCsvLine(line)
    if (f.length < 2) continue

    const fecha = f[0]
    if (!/^\d{2}\/\d{2}\/\d{4}$/.test(fecha)) continue

    const descripcion = f[1] || ''
    const debito      = parseMonto(f[2])   // already negative in some exports
    const credito     = parseMonto(f[3])   // positive value
    const balance     = parseMonto(f[4])

    // This format states the side explicitly (separate débito/crédito columns),
    // so there is nothing to infer and no SIGN_UNDETERMINED case here.
    let monto
    if (credito !== null && credito !== 0) monto =  Math.abs(credito)
    else if (debito !== null)              monto = -Math.abs(debito)
    else continue

    const concepto = normalizeConcepto(descripcion)

    rows.push({
      fecha,
      fecha_us:       toUsDate(fecha),
      concepto,
      monto,
      moneda:         'DOP',
      tarjeta_cuenta: cuenta,
      destino:        descripcion,
      total:          balance,
      banco,
      tipo:           deriveTipo({ monto, concepto }),
    })
  }
  return withWarnings(rows, warnings)
}

// ── Format detector ───────────────────────────────────────────────────────────

/**
 * Inspect the header and return the correct parser function, or null.
 *
 * Returning null when NEITHER shape matches is what makes the guard in
 * `pipeline.js` (`popularCsv.detect(content) !== null`) meaningful — the old
 * version always returned a function, so an arbitrary CSV was accepted as a
 * Banco Popular export and then produced zero rows instead of a 422.
 *
 * @returns {Function|null} parseMovimientos | parseBancoPopular177 | null
 */
function detect(content) {
  const s = String(content || '')
  if (/Titular,/i.test(s.slice(0, 300))) return parseMovimientos
  if (/^\s*Fecha Posteo/im.test(s))      return parseBancoPopular177
  if (/^\s*Fecha,/im.test(s))            return parseMovimientos
  return null
}

module.exports = { parseBancoPopular177, parseMovimientos, detect }
