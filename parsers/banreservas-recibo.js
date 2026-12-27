'use strict'
/**
 * parsers/banreservas-recibo.js
 *
 * Parses Banreservas transaction confirmation emails saved as PDF.
 * Two email layouts exist:
 *
 *   Format 1 (old): each field inline on one line, separated by many spaces
 *     "Transacción:             Transferencia a Tercero"
 *     "Destino:                 SR X, Cuenta de ahorro DOP ** - 0000"
 *     "Fecha/Hora:              22 de Agosto 2025 - 10:04 AM"
 *     "Numero de                200000000002"   (reference continues on next line)
 *
 *   Format 2 (new): label on its own line, value(s) on next line(s)
 *     "Monto:"  "DOP 9,500.00"
 *     "Destino:" "SR X, Cuenta de" "ahorro DOP ** - 0000"
 *     "Fecha de transacción:" "13 de Marzo 2026 - 07:46 PM"
 *     "Número de transacción:" "200000000003"
 */

const path = require('path')
const { pdfToText } = require('./utils/pdf-utils')
const { parseMonto, monthNumber } = require('./utils/common')

// "13 de Marzo 2026 - 07:46 PM" → "13/03/2026"
function parseReciboDate(str) {
  if (!str) return null
  const m = /(\d{1,2})\s+de\s+([A-Za-záéíóúÁÉÍÓÚ]+)\s+(\d{4})/i.exec(str)
  if (!m) return null
  const mes = monthNumber(m[2])
  if (!mes) return null
  return m[1].padStart(2, '0') + '/' + mes + '/' + m[3]
}

/**
 * "DOP 9,500.00" / "USD 250.00" / "RD$ 9,500.00" → { monto, moneda }.
 *
 * The old version's regex REQUIRED the literal "DOP", so a receipt denominated
 * in dollars returned null and the caller reported "No date/amount found" — a
 * message that sent people looking for a broken date on a document whose date
 * was fine. Both currencies are accepted now, and the currency actually printed
 * is reported instead of being assumed.
 */
function parseMontoMoneda(str) {
  if (!str) return { monto: null, moneda: null }
  const m = /\b(DOP|USD|RD\$|US\$)\s*\$?\s*([\d.,]+)/i.exec(String(str))
  if (!m) return { monto: null, moneda: null }
  const moneda = /^US/i.test(m[1]) || /^USD$/i.test(m[1]) ? 'USD' : 'DOP'
  return { monto: parseMonto(m[2]), moneda }
}

// Extract dest name and last-4 from a combined string like
//   "SR NOMBRE SINTETICO, Cuenta de ahorro DOP ** - 0000"
function parseDestino(str) {
  if (!str) return { nombre: null, cuenta4: null }
  // Name is everything before the first ", Cuenta" or just ", Cuenta"
  const comaCuenta = str.search(/,\s*Cuenta/i)
  const nombre = comaCuenta >= 0 ? str.slice(0, comaCuenta).trim() : str.trim()
  const acctMatch = str.match(/\*\*\s*-\s*(\d+)/)
  return {
    nombre: nombre.replace(/,$/, '').trim() || null,
    cuenta4: acctMatch ? acctMatch[1] : null,
  }
}

/**
 * Parse one Banreservas receipt PDF.
 * @returns {{ fecha, monto, moneda, tipo, destinatario, cuenta4, numeroRef, fileName }}
 *          or null if the file can't be parsed.
 */
function parseRecibo(filePath) {
  const { layout } = pdfToText(filePath)
  const lines = layout.split('\n').map(l => l.trim()).filter(Boolean)

  // Detect format: Format 1 has values inline after the label+many-spaces
  // Reliable indicator: "Fecha/Hora:" label only exists in Format 1.
  const isFormat1 = lines.some(l => /^Fecha\/Hora:\s+/i.test(l))

  let fecha = null, monto = null, moneda = null, tipo = null
  let destinatario = null, cuenta4 = null, numeroRef = null

  if (isFormat1) {
    // ── Format 1: inline fields ─────────────────────────────────────────────
    // Each relevant line looks like "LABEL:    VALUE" (2+ spaces between)
    const inline = (line, prefix) => {
      const re = new RegExp('^' + prefix + '\\s{2,}(.+)$', 'i')
      const m = re.exec(line)
      return m ? m[1].trim() : null
    }

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]

      const txn = inline(l, 'Transacci[oó]n:')
      if (txn !== null) { tipo = txn; continue }

      const dest = inline(l, 'Destino:')
      if (dest !== null) {
        const { nombre, cuenta4: c4 } = parseDestino(dest)
        destinatario = nombre; cuenta4 = c4; continue
      }

      const mnt = inline(l, 'Monto:')
      if (mnt !== null) {
        const parsed = parseMontoMoneda(mnt)
        monto = parsed.monto; moneda = parsed.moneda || moneda
        continue
      }

      const fh = inline(l, 'Fecha\\/Hora:')
      if (fh !== null) { fecha = parseReciboDate(fh); continue }

      // "Numero de   200000000002"  (ref split: label on next line = "referencia:")
      const numRef = inline(l, 'Numero de')
      if (numRef !== null && /^\d+$/.test(numRef)) { numeroRef = numRef; continue }
    }

  } else {
    // ── Format 2: label on its own line ─────────────────────────────────────
    const STOP_LABELS = new Set([
      'Monto:', 'Transacción:', 'Origen:', 'Destino:',
      'Fecha de transacción:', 'Impuestos:', 'Número de transacción:', 'Comisión:',
    ])

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      const next = () => lines[i + 1] || ''

      if (l === 'Transacción:')          { tipo  = next(); i++; continue }
      if (l === 'Número de transacción:') { numeroRef = next().trim(); i++; continue }

      if (l === 'Monto:') {
        const parsed = parseMontoMoneda(next())
        monto = parsed.monto; moneda = parsed.moneda || moneda
        i++; continue
      }

      if (l === 'Fecha de transacción:') {
        // Some PDFs have the label repeated twice before the actual date value
        let j = i + 1
        while (j < lines.length && lines[j] === 'Fecha de transacción:') j++
        fecha = parseReciboDate(lines[j] || '')
        i = j   // skip repeated labels + date line (loop will increment past it)
        continue
      }

      if (l === 'Destino:') {
        // Collect lines until we hit another known label
        const destLines = []
        let j = i + 1
        while (j < lines.length && !STOP_LABELS.has(lines[j])) {
          destLines.push(lines[j]); j++
        }
        const combined = destLines.join(' ')
        const parsed = parseDestino(combined)
        destinatario = parsed.nombre; cuenta4 = parsed.cuenta4
        i = j - 1  // skip consumed lines (loop i++ will advance past last)
        continue
      }
    }
  }

  if (!fecha || monto === null) return null

  return {
    fecha,
    monto,
    // Only defaulted once the document genuinely said nothing about currency.
    moneda: moneda || 'DOP',
    moneda_asumida: moneda ? undefined : true,
    tipo: tipo || 'Transferencia',
    destinatario,
    cuenta4,
    numeroRef,
    fileName: path.basename(filePath),
  }
}

// `parseAllRecibos(dir)` used to live here: it walked a DIRECTORY with
// fs.readdirSync and console.log'd a summary. This is a stateless HTTP service
// that receives ONE file per request and has no directory to walk, so nothing
// could call it. Removed along with the `fs` import it was the only user of.

module.exports = { parseRecibo, parseReciboDate, parseMontoMoneda }
