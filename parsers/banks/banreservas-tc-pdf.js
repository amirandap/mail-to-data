'use strict'
/**
 * parsers/banks/banreservas-tc-pdf.js
 * Parser for Banreservas credit card PDF statements — VISA EMPRESARIAL,
 * MASTERCARD BLACK y cualquier otra tarjeta del banco (mismo diseño: lo único
 * que cambia es el nombre del producto) — DUAL-CURRENCY: the same card carries an RD$ balance and a
 * US$ balance in the SAME statement, each its own block:
 *
 *   **** Saldo inicial <period> RD$ <balance>
 *   1234  05/Ago  05/ago.  PAGO RECIBIDO VIA LBTR         0.00      22,222.00
 *   1234  05/Ago  06/ago.  DGA SANTO DOMINGO DO       33,333.00          0.00
 *   **** Totales en <period> RD$ <total débitos>  <total créditos>
 *
 *   **** Saldo inicial <period> US$ <balance>
 *   ... same shape ...
 *   **** Totales en <period> US$ ...
 *
 * Each row already carries its own signed columns (Débitos | Créditos) — no
 * ambiguous-column-position problem like BLH's single-currency table. A
 * Débito is a charge (gasto, negative); a Crédito is a payment/refund
 * (ingreso, positive). Exactly one of the two is non-zero per row.
 *
 * Un estado puede traer VARIAS tarjetas (titular + adicionales: la Mastercard
 * mezcla 1111 y 2222): el número de la columna "Tarjeta" de cada fila es el de
 * esa fila, no el del encabezado. Los cargos de la propia tarjeta (comisiones,
 * intereses, seguro, renovación) vienen SIN fecha de transacción — sólo la de
 * proceso —, y se toman con esa.
 *
 * El estado imprime "Totales en <período> RD$|US$ <débitos> <créditos>" por
 * moneda: el parseo se autovalida contra eso (VERIFICATION_MISMATCH).
 *
 * Dates print as "DD/Mmm" with NO year — the statement itself only carries
 * ONE date that has a year ("Fecha de Corte"), so every transaction date is
 * assumed to fall in that same year. Statements span at most a few weeks, so
 * this is safe unless a corte lands within the first days of January for
 * transactions dated late December — not observed in the sample this was
 * built against and worth revisiting if it ever is.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { MONTHS_ES_ABBR, deriveTipo, normalizeConcepto, warn } = require('../utils/common')

/**
 * La detección NO depende del nombre del producto ("VISA EMPRESARIAL", "MASTERCARD BLACK",
 * mañana otro): ese texto es lo único que cambia entre tarjetas del banco. Se reconoce por la
 * ESTRUCTURA del documento, que es la misma para todas:
 *   - emisor: banreservas.com
 *   - cabecera de columnas "Tarjeta  Transacción  Proceso"
 *   - bloques de saldo por moneda: "**** Saldo inicial …" y "**** Totales en …"
 * Ninguna otra plantilla del repo imprime esos marcadores (verificado en test).
 */
function detect(layoutText) {
  return /banreservas\.com/i.test(layoutText) &&
    /^.*\bTarjeta\s+Transacci[oó]n\s+Proceso\b/im.test(layoutText) &&
    /\*{4}\s*Saldo inicial/i.test(layoutText) &&
    /\*{4}\s*Totales en/i.test(layoutText)
}

const CORTE_RE = /Fecha de Corte\s+(\d{1,2})\s+([A-ZÁÉÍÓÚ]{3,4})\s+(\d{4})/i
const CARD_RE = /N[úu]mero de Tarjeta\s+\*+-?\*+-?\*+(\d{4})/i
const CURRENCY_BLOCK_RE = /\*{4}\s*Saldo inicial\s+\S+\s+(RD\$|US\$)/gi
const TOTALES_RE = /\*{4}\s*Totales en/i
const TOTALES_VALUES_RE = /\*{4}\s*Totales en\s+\S+\s+(RD\$|US\$)\s+(-?[\d,]+\.\d{2})\s+(-?[\d,]+\.\d{2})/i
// La fecha de transacción es OPCIONAL: los cargos propios de la tarjeta sólo traen la de proceso.
const TX_RE = /^\s*(\d{3,4})\s+(?:(\d{1,2}\/[A-Za-zÁÉÍÓÚáéíóú]{3})\s+)?(\d{1,2}\/[A-Za-zÁÉÍÓÚáéíóú]{3}\.?)\s+(.+?)\s+(-?[\d,]+\.\d{2})\s+(-?[\d,]+\.\d{2})\s*$/

const CURRENCY_MAP = { 'RD$': 'DOP', 'US$': 'USD' }

function parseTxDate(dateStr, yyyy, corteMonth) {
  const m = String(dateStr || '').match(/^(\d{1,2})\/([A-Za-zÁÉÍÓÚáéíóú]{3})/)
  if (!m) return null
  const dd = m[1].padStart(2, '0')
  const mm = MONTHS_ES_ABBR[m[2].toUpperCase()]
  if (!mm) return null
  // Un consumo de un mes POSTERIOR al del corte es del año anterior (corte de enero con compras de diciembre).
  const year = corteMonth && Number(mm) > Number(corteMonth) ? String(Number(yyyy) - 1) : yyyy
  return `${year}-${mm}-${dd}`
}

function parse(layoutText, _fileName) {
  const warnings = []

  const cm = layoutText.match(CARD_RE)
  const cardLast4 = cm ? cm[1] : ''
  if (!cardLast4) warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró "Número de Tarjeta" en el PDF'))

  const cortem = layoutText.match(CORTE_RE)
  let fechaCorte = null
  if (cortem) {
    const dd = cortem[1].padStart(2, '0')
    const mm = MONTHS_ES_ABBR[cortem[2].toUpperCase()]
    const yyyy = cortem[3]
    if (mm) fechaCorte = `${yyyy}-${mm}-${dd}`
  }
  if (!fechaCorte) {
    warnings.push(warn('NO_CUTOFF_DATE', 'no se encontró "Fecha de Corte" en el PDF'))
  }
  const yyyy = fechaCorte ? fechaCorte.slice(0, 4) : null
  const corteMonth = fechaCorte ? fechaCorte.slice(5, 7) : null
  const printedTotals = {}

  const lines = layoutText.split('\n')
  const transactions = []

  // Currency scope: everything from a "Saldo inicial ... RD$/US$" marker up to
  // its matching "Totales en" line belongs to that currency's block.
  let currentCurrency = null
  for (const raw of lines) {
    const startm = raw.match(/\*{4}\s*Saldo inicial\s+\S+\s+(RD\$|US\$)/i)
    if (startm) { currentCurrency = CURRENCY_MAP[startm[1]] || null; continue }
    if (TOTALES_RE.test(raw)) {
      const totm = raw.match(TOTALES_VALUES_RE)
      if (totm) printedTotals[CURRENCY_MAP[totm[1]]] = { debito: parseMonto(totm[2]) || 0, credito: parseMonto(totm[3]) || 0 }
      currentCurrency = null
      continue
    }
    if (!currentCurrency || !yyyy) continue

    const tm = raw.match(TX_RE)
    if (!tm) continue
    const [, rowCard, fechaTx, fechaProceso, descRaw, debitoStr, creditoStr] = tm
    const isoDate = parseTxDate(fechaTx || fechaProceso, yyyy, corteMonth)
    if (!isoDate) continue

    const debito = parseMonto(debitoStr) || 0
    const credito = parseMonto(creditoStr) || 0
    if (debito === 0 && credito === 0) continue
    const monto = credito > 0 ? credito : -debito

    const desc = normalizeConcepto(descRaw.replace(/\s{2,}/g, ' ').trim())
    const [y, mo, d] = isoDate.split('-')

    transactions.push({
      fecha: `${d}/${mo}/${y}`,
      fecha_us: `${mo}/${d}/${y}`,
      fecha_iso: isoDate,
      concepto: desc,
      monto,
      moneda: currentCurrency,
      tarjeta_cuenta: rowCard.slice(-4),
      destino: '',
      total: null,
      banco: bankId('banreservas'),
      tipo: deriveTipo({ monto, concepto: desc }),
    })
  }

  if (transactions.length === 0) {
    warnings.push(warn('EXTRACTION_TRUNCATED', 'no se extrajo ninguna transacción del estado'))
  }

  // Autovalidación contra los "Totales en" impresos de cada moneda.
  for (const [moneda, printed] of Object.entries(printedTotals)) {
    const rows = transactions.filter(t => t.moneda === moneda)
    const debito = rows.filter(t => t.monto < 0).reduce((a, t) => a - t.monto, 0)
    const credito = rows.filter(t => t.monto > 0).reduce((a, t) => a + t.monto, 0)
    if (Math.abs(debito - printed.debito) > 0.01) {
      warnings.push(warn('VERIFICATION_MISMATCH', `${moneda}: débitos extraídos ${debito.toFixed(2)} ≠ impresos ${printed.debito.toFixed(2)}`))
    }
    if (Math.abs(credito - printed.credito) > 0.01) {
      warnings.push(warn('VERIFICATION_MISMATCH', `${moneda}: créditos extraídos ${credito.toFixed(2)} ≠ impresos ${printed.credito.toFixed(2)}`))
    }
  }

  return {
    transactions,
    fechaCorte,
    bankId: bankId('banreservas'),
    cardType: 'credito',
    cardLast4,
    accountNo: cardLast4,
    periodo: { from: null, to: fechaCorte },
    warnings,
  }
}

module.exports = { detect, parse }
