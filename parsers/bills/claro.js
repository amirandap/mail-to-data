'use strict'
/**
 * parsers/bills/claro.js
 * Claro (Compañía Dominicana de Teléfonos) bill PDF parser.
 *
 * detect(raw)  → boolean
 * parse(layout, raw) → { fecha_vencimiento, monto_factura, balance, ncf, balance_anterior, pagos_realizados, total_a_pagar }
 */
const { parseDate, parseMonto } = require('./utils')

const SLUG = 'claro'

function detect(raw) {
  return /compa[ñn][ií]a\s+dominicana\s+de\s+tel[eé]fonos/i.test(raw)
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

  // NCF: Claro PDFs do not include NCF/eNCF — only an internal "Secuencia" number
  // We store Secuencia separately, not as ncf
  let secuencia = null
  const seqMatch = text.match(/Secuencia\s*:\s*(\d{10,})/i)
  if (seqMatch) secuencia = seqMatch[1]

  // Due date: "Fecha Límite de Pago   Abril   12, 2026"
  const dateRe = /fecha\s+l[ií]mite\s+de\s+pago\s+(.+)/gi
  for (const m of text.matchAll(dateRe)) {
    const parsed = parseDate(m[1].trim())
    if (parsed) {
      fecha_vencimiento = parsed
      break
    }
  }

  // Balance anterior
  const prevMatch = text.match(/balance\s+anterior\s+([\d,]+\.\d{2})/i)
  if (prevMatch) balance_anterior = parseMonto(prevMatch[1])

  // Pagos realizados: "Pago recibido,Ene 01. Gracias   -1,000.00CR" or "Pago recibido   0.00"
  const pagoMatch = text.match(/pago\s+recibido[^]*?([\d,]+\.\d{2})/i)
  if (pagoMatch) pagos_realizados = parseMonto(pagoMatch[1])

  // Monthly charge: "Total del Mes   $ 1,000.00"
  const montoMatch = text.match(/total\s+del\s+mes\s*\$?\s*([\d,]+\.\d{2})/i)
  if (montoMatch) {
    monto_factura = parseMonto(montoMatch[1])
  }

  // Total por Pagar: "Total por Pagar   $ 2,000.00"
  const balMatch = text.match(/total\s+por\s+pagar\s*\$?\s*([\d,]+\.\d{2})/i)
  if (balMatch) {
    total_a_pagar = parseMonto(balMatch[1])
    balance = total_a_pagar
  }

  return { fecha_vencimiento, monto_factura, balance, ncf, secuencia, balance_anterior, pagos_realizados, total_a_pagar }
}

module.exports = { SLUG, detect, parse }
