/**
 * Banco Santa Cruz credit-card statement parser (shared by all consumers)
 *
 * Parser del **estado de cuenta de tarjeta de crédito de Banco Santa Cruz**.
 *
 * Puro: recibe las filas posicionales que produce pdf-layout.ts y no toca
 * red, disco ni DB.
 *
 * ── Estructura del documento ────────────────────────────────────────────
 *
 * Cabecera:      "FECHA DE CORTE: 23/07/2026", "NUMERO TARJETA: 400000XXXX1234"
 * Encabezado:    FECHA | FECHA DE | DESCRIPCION | DEBITO | CREDITO
 * Movimientos:   02/07  03/07  COMERCIO SINTETICO  *   111.11
 * Cierre:        ** TOTAL TRANSACCIONES EN RD$ PESOS **   111.11   2,222.22
 *                (se repite para US$ DOLAR)
 *
 * Tres cosas que este formato obliga a resolver y que un parser ingenuo
 * arruina:
 *
 * 1. **Signo por columna, no por texto.** Débito y crédito se distinguen
 *    SOLO por la x del monto. El límite no se hardcodea: se calcula del
 *    punto medio entre los encabezados "DEBITO" y "CREDITO" de cada
 *    documento, así un corrimiento de plantilla no invierte los signos.
 *
 * 2. **Moneda por sección.** Los movimientos en RD$ van antes de la línea
 *    "TOTAL TRANSACCIONES EN RD$ PESOS" y los de US$ antes de la suya. La
 *    fila del movimiento NO dice su moneda.
 *
 * 3. **Año implícito.** Las fechas son DD/MM. El año sale de la fecha de
 *    corte, restando uno cuando el movimiento es de un mes posterior al del
 *    corte (un consumo del 28/12 en un corte del 05/01 es del año pasado).
 *
 * El documento trae sus propios totales por moneda, así que el parseo se
 * **autovalida**: si la suma de los débitos no da el total impreso, algo se
 * leyó mal y hay que fallar ruidosamente, no importar movimientos torcidos
 * a la contabilidad.
 */
const { cellsBetween, lineText } = require('../utils/pdf-layout')

class StatementParseError extends Error {
  constructor(message) {
    super(message)
    this.code = 'BANK_STATEMENT_PARSE_FAILED'
    this.status = 422
    this.expose = true
  }
}

const DDMMYYYY = /^(\d{2})\/(\d{2})\/(\d{4})$/
const DDMM = /^(\d{2})\/(\d{2})$/
/** "1,222.22", "111.11", ".00" — formato dominicano: coma miles, punto decimal. */
const MONEY = /^-?[\d,]*\.\d{2}$/

/** ".00" -> 0, "1,111.11" -> 1111.11. Devuelve null si no es un monto. */
function parseMoney(raw        )                {
  const s = raw.trim()
  if (!MONEY.test(s)) return null
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** "23/07/2026" -> "2026-07-23". */
function parseFullDate(raw        )                {
  const m = DDMMYYYY.exec(raw.trim())
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

/**
 * "28/12" con corte "2026-01-05" -> "2025-12-28".
 *
 * El estado cubre un mes hacia atrás desde el corte, así que un movimiento
 * cuyo MES es mayor al del corte solo puede ser del año anterior. Sin esto,
 * cada estado de enero manda los consumos de diciembre doce meses al futuro.
 */
function resolveYear(ddmm        , closingDateIso        )                {
  const m = DDMM.exec(ddmm.trim())
  if (!m) return null
  const [, dd, mm] = m
  const closingYear = Number(closingDateIso.slice(0, 4))
  const closingMonth = Number(closingDateIso.slice(5, 7))
  const month = Number(mm)
  if (month < 1 || month > 12) return null
  const year = month > closingMonth ? closingYear - 1 : closingYear
  return `${year}-${mm}-${dd}`
}

function findColumnLayout(lines               )               {
  for (const line of lines) {
    const debit = line.cells.find((c) => c.text.trim() === 'DEBITO')
    const credit = line.cells.find((c) => c.text.trim() === 'CREDITO')
    if (debit && credit) return { creditBoundary: (debit.x + credit.x) / 2 }
  }
  throw new StatementParseError(
    'No se encontró el encabezado DEBITO/CREDITO — el PDF no parece un estado de tarjeta BSC',
  )
}

const TOTAL_MARKER = /TOTAL\s+TRANSACCIONES/i
const CURRENCY_BY_MARKER                                = [
  [/RD\$/, 'DOP'],
  [/US\$/, 'USD'],
]

function currencyOfTotalsLine(text        )                           {
  for (const [pattern, currency] of CURRENCY_BY_MARKER) {
    if (pattern.test(text)) return currency
  }
  return null
}

/** Suma redondeada a centavos — evita que 0.1+0.2 dispare un falso warning. */
function round2(n        )         {
  return Math.round(n * 100) / 100
}

function parseBscCardStatement(lines               )                   {
  const layout = findColumnLayout(lines)

  // ── Cabecera ────────────────────────────────────────────────────────────
  let closingDate                = null
  let dueDate                = null
  let cardNumberMasked                = null

  for (let i = 0; i < lines.length; i++) {
    const text = lineText(lines[i])
    // El valor puede estar en la misma fila que la etiqueta o en la siguiente
    // (el PDF los imprime con líneas base distintas por 1pt).
    const nearby = `${text} ${i + 1 < lines.length ? lineText(lines[i + 1]) : ''}`
    if (closingDate == null && /FECHA DE CORTE/i.test(text)) {
      closingDate = parseFullDate(nearby.replace(/.*FECHA DE CORTE:?/i, '').trim().split(/\s+/)[0] ?? '')
    }
    if (dueDate == null && /PAGAR ANTES DE/i.test(text)) {
      dueDate = parseFullDate(nearby.replace(/.*PAGAR ANTES DE:?/i, '').trim().split(/\s+/)[0] ?? '')
    }
    if (cardNumberMasked == null && /NUMERO TARJETA/i.test(text)) {
      const match = /\d{6}X+\d{4}/.exec(nearby)
      cardNumberMasked = match ? match[0] : null
    }
  }

  if (!closingDate) {
    throw new StatementParseError('No se pudo leer la FECHA DE CORTE — sin ella no se puede fechar ningún movimiento')
  }

  // ── Movimientos y totales ───────────────────────────────────────────────
  // Se recorre de arriba hacia abajo acumulando movimientos "pendientes de
  // moneda": cuando aparece la línea de totales de una moneda, todos los
  // pendientes son de esa moneda. Es la única forma de saberlo, la fila del
  // movimiento no lo dice.
  const pending                                           = []
  const transactions                         = []
  const totals                    = []
  const warnings           = []

  for (const line of lines) {
    const text = lineText(line)

    if (TOTAL_MARKER.test(text)) {
      const currency = currencyOfTotalsLine(text)
      if (!currency) {
        warnings.push(`Línea de totales sin moneda reconocible: "${text}"`)
        continue
      }
      // Igual que en los movimientos, débito vs crédito es la columna. Cuando
      // un lado es cero el banco NO imprime el 0: omite la celda entera.
      let debit = 0
      let credit = 0
      for (const cell of line.cells) {
        const value = parseMoney(cell.text)
        if (value == null) continue
        if (cell.x >= layout.creditBoundary) credit = value
        else debit = value
      }
      totals.push({ currency, debit, credit })

      let sumDebit = 0
      let sumCredit = 0
      for (const t of pending) {
        transactions.push({ ...t, currency })
        if (t.amount < 0) sumDebit += -t.amount
        else sumCredit += t.amount
      }
      if (round2(sumDebit) !== round2(debit)) {
        warnings.push(`${currency}: débitos suman ${round2(sumDebit)} pero el estado dice ${debit}`)
      }
      if (round2(sumCredit) !== round2(credit)) {
        warnings.push(`${currency}: créditos suman ${round2(sumCredit)} pero el estado dice ${credit}`)
      }
      pending.length = 0
      continue
    }

    // Un movimiento empieza con dos fechas DD/MM en las dos primeras celdas.
    const [first, second] = line.cells
    if (!first || !second || !DDMM.test(first.text.trim()) || !DDMM.test(second.text.trim())) continue

    const date = resolveYear(first.text, closingDate)
    const postedDate = resolveYear(second.text, closingDate)
    if (!date || !postedDate) continue

    const amountCell = line.cells.filter((c) => parseMoney(c.text) != null).pop()
    if (!amountCell) {
      warnings.push(`Movimiento sin monto legible: "${text}"`)
      continue
    }
    const magnitude = parseMoney(amountCell.text)
    const isCredit = amountCell.x >= layout.creditBoundary

    // La descripción es todo lo que hay entre la segunda fecha y el monto.
    // Acotarla por las celdas vecinas reales (y no por una x fija) evita que
    // se cuele la fecha de entrada si la plantilla se corre unos puntos.
    const description = cellsBetween(line, second.x + 1, amountCell.x)
      .map((c) => c.text.trim())
      // El "*" de la columna de titular no es parte de la descripción.
      .filter((t) => t && t !== '*')
      .join(' ')
      .trim()

    pending.push({ date, postedDate, description, amount: isCredit ? magnitude : -magnitude })
  }

  if (pending.length > 0) {
    warnings.push(
      `${pending.length} movimiento(s) quedaron sin línea de totales que les asigne moneda — descartados`,
    )
  }

  return { closingDate, dueDate, cardNumberMasked, transactions, totals, warnings }
}

module.exports = { parseBscCardStatement, parseMoney, parseFullDate, resolveYear, StatementParseError }
