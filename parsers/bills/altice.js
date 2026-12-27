'use strict'
/**
 * parsers/bills/altice.js
 * Altice Dominicana bill PDF parser.
 *
 * detect(raw)  → boolean
 * parse(layout, raw) → { fecha_vencimiento, monto_factura, balance, ncf, balance_anterior, pagos_realizados, total_a_pagar }
 */
const { parseDate, parseMonto } = require('./utils')

const SLUG = 'altice'

function detect(raw) {
  return /altice\s+dominicana/i.test(raw)
}

function parse(layout, raw) {
  const text = layout || raw
  let fecha_vencimiento = null
  let monto_factura = null
  let balance = null
  let ncf = null
  let balance_anterior = null
  let pagos_realizados = null
  let total_a_pagar = null

  // e-NCF: E310000000001 (may have leading whitespace/form feeds)
  const ncfMatch = text.match(/e-?NCF\s*:\s*([A-Z]\d{11,})/i)
  if (ncfMatch) ncf = ncfMatch[1]

  // Due date: "Pagar antes de:" with date on next line
  const dueFallback = raw.match(/pagar\s+antes\s+de\s*:?\s*\n\s*(\d{1,2}\s+de\s+\w+\s+\d{4})/i)
  if (dueFallback) {
    fecha_vencimiento = parseDate(dueFallback[1])
  }
  if (!fecha_vencimiento) {
    const m = text.match(/pagar\s+antes\s+de\s*:?\s*(.+)/i)
    if (m) fecha_vencimiento = parseDate(m[1])
  }

  // Balance previo (previous balance)
  const prevMatch = text.match(/balance\s+previo\s+([\d,]+\.\d{2})/i)
  if (prevMatch) balance_anterior = parseMonto(prevMatch[1])

  // Pagos realizados (may be negative: -1,111.11)
  const pagosMatch = text.match(/pagos\s+realizados\s+-?([\d,]+\.\d{2})/i)
  if (pagosMatch) pagos_realizados = parseMonto(pagosMatch[1])

  // Monthly charge: "Total cargos del mes" → amount
  const cargoMatch = raw.match(/Total cargos del mes[\s\S]*?(?:RD)?\$\s*([\d,]+\.\d{2})/i)
  if (cargoMatch) {
    monto_factura = parseMonto(cargoMatch[1])
  }
  if (monto_factura == null) {
    const m = text.match(/total\s+a\s+pagar\s*[:.]?\s*(?:RD)?\$?\s*([\d,]+\.\d{2})/i)
    if (m) monto_factura = parseMonto(m[1])
  }

  // Total a pagar (balance due = previous balance + current charges)
  const totalIdx = raw.indexOf('Total a pagar')
  if (totalIdx >= 0) {
    const afterTotal = raw.substring(totalIdx)
    const rdMatch = afterTotal.match(/RD\$\s*([\d,]+\.\d{2})/)
    if (rdMatch) {
      total_a_pagar = parseMonto(rdMatch[1])
      balance = total_a_pagar
    }
  }

  return { fecha_vencimiento, monto_factura, balance, ncf, balance_anterior, pagos_realizados, total_a_pagar }
}

module.exports = { SLUG, detect, parse }
