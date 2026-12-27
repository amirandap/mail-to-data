const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  parseBscCardStatement,
  parseMoney,
  parseFullDate,
  resolveYear,
  StatementParseError,
} = require('../../parsers/banks/bsc-credit-pdf')

// Las x de estos helpers imitan la plantilla del estado
// (encabezado DEBITO en 470 y CREDITO en 546; montos alineados a la derecha,
// débitos cayendo en ~479-494 y créditos en ~560-575). Mantenerlas fieles es
// lo que hace que el test cubra la única regla que importa acá: la columna
// decide el signo.
const DEBIT_X = 489
const CREDIT_X = 566

let y = 1000
function line(cells                    )              {
  return { page: 1, y: y--, cells: cells.map(([x, text]) => ({ x, text })) }
}

function header()                {
  return [
    line([[404, 'FECHA DE CORTE:']]),
    line([[556, '23/07/2026']]),
    line([[404, 'PAGAR ANTES DE:']]),
    line([[556, '18/08/2026']]),
    line([[404, 'NUMERO TARJETA:']]),
    line([[512, '400000XXXXXX1234']]),
    line([[33, 'FECHA'], [79, 'FECHA DE'], [258, 'DESCRIPCION'], [470, 'DEBITO'], [546, 'CREDITO']]),
  ]
}

function movement(date        , posted        , desc          , amount        , column        )              {
  const cells                     = [[33, date], [85, posted]]
  let x = 126
  for (const word of desc) {
    cells.push([x, word])
    x += 30
  }
  cells.push([404, '*'])
  cells.push([column, amount])
  return line(cells)
}

function totals(currency               , debit               , credit               )              {
  const cells                     = [
    [171, '**'], [185, 'TOTAL'], [214, 'TRANSACCIONES'], [281, 'EN'],
    [311, currency], [330, currency === 'RD$' ? 'PESOS' : 'DOLAR'], [359, '**'],
  ]
  if (debit) cells.push([489, debit])
  if (credit) cells.push([560, credit])
  return line(cells)
}

test('parseMoney entiende el formato dominicano y rechaza lo que no es monto', () => {
  assert.equal(parseMoney('1,222.22'), 1222.22)
  assert.equal(parseMoney('111.11'), 111.11)
  assert.equal(parseMoney('.00'), 0)
  assert.equal(parseMoney('23/07'), null)
  assert.equal(parseMoney('TITULAR'), null)
  assert.equal(parseMoney('400000XXXXXX1234'), null)
})

test('parseFullDate convierte DD/MM/YYYY a ISO', () => {
  assert.equal(parseFullDate('23/07/2026'), '2026-07-23')
  assert.equal(parseFullDate('23/07'), null)
})

test('resolveYear usa el año del corte cuando el mes no lo supera', () => {
  assert.equal(resolveYear('02/07', '2026-07-23'), '2026-07-02')
  assert.equal(resolveYear('23/06', '2026-07-23'), '2026-06-23')
})

test('resolveYear retrocede un año en el corte de enero', () => {
  // Un consumo del 28/12 en un estado cortado el 05/01/2026 es de 2025.
  assert.equal(resolveYear('28/12', '2026-01-05'), '2025-12-28')
  assert.equal(resolveYear('03/01', '2026-01-05'), '2026-01-03')
})

test('resolveYear rechaza entradas que no son DD/MM', () => {
  assert.equal(resolveYear('2026-07-02', '2026-07-23'), null)
  assert.equal(resolveYear('45/99', '2026-07-23'), null)
})

test('lee la cabecera del estado', () => {
  const st = parseBscCardStatement([...header(), totals('RD$', null, null)])
  assert.equal(st.closingDate, '2026-07-23')
  assert.equal(st.dueDate, '2026-08-18')
  assert.equal(st.cardNumberMasked, '400000XXXXXX1234')
})

test('la COLUMNA del monto define el signo, no la descripcion', () => {
  const st = parseBscCardStatement([
    ...header(),
    movement('02/07', '03/07', ['COMERCIO', 'SINTETICO', 'NORTE'], '111.11', DEBIT_X),
    movement('15/07', '16/07', ['PAGO', 'POR', 'BANCANET'], '7,777.77', CREDIT_X),
    totals('RD$', '111.11', '7,777.77'),
  ])
  assert.equal(st.warnings.length, 0)
  assert.equal(st.transactions[0].amount, -111.11)
  assert.equal(st.transactions[1].amount, 7777.77)
})

test('dos movimientos de igual texto y monto se separan por columna', () => {
  // Un mismo concepto y monto puede aparecer como cargo y como reverso el
  // mismo día. Solo la columna los distingue.
  const st = parseBscCardStatement([
    ...header(),
    movement('08/05', '08/05', ['EMISION', 'TARJETA'], '500.00', CREDIT_X),
    movement('08/05', '08/05', ['EMISION', 'TARJETA'], '500.00', DEBIT_X),
    totals('RD$', '500.00', '500.00'),
  ])
  assert.equal(st.warnings.length, 0)
  assert.deepEqual(st.transactions.map((t) => t.amount), [500, -500])
})

test('la moneda sale de la seccion, no de la fila del movimiento', () => {
  const st = parseBscCardStatement([
    ...header(),
    movement('02/07', '03/07', ['COMERCIO', 'SINTETICO'], '111.11', DEBIT_X),
    totals('RD$', '111.11', null),
    movement('23/06', '25/06', ['PROVEEDOR', 'EXTERIOR'], '1,222.22', DEBIT_X),
    totals('US$', '1,222.22', null),
  ])
  assert.equal(st.warnings.length, 0)
  assert.deepEqual(st.transactions.map((t) => t.currency), ['DOP', 'USD'])
  assert.deepEqual(st.totals, [
    { currency: 'DOP', debit: 111.11, credit: 0 },
    { currency: 'USD', debit: 1222.22, credit: 0 },
  ])
})

test('la descripcion excluye las fechas y el asterisco de titular', () => {
  const st = parseBscCardStatement([
    ...header(),
    movement('02/07', '03/07', ['COMERCIO', 'SINTETICO', 'NORTE'], '111.11', DEBIT_X),
    totals('RD$', '111.11', null),
  ])
  assert.equal(st.transactions[0].description, 'COMERCIO SINTETICO NORTE')
})

test('avisa cuando lo sumado no cuadra con el total impreso', () => {
  const st = parseBscCardStatement([
    ...header(),
    movement('02/07', '03/07', ['COMERCIO', 'SINTETICO'], '111.11', DEBIT_X),
    totals('RD$', '999.99', null),
  ])
  assert.equal(st.transactions.length, 1)
  assert.equal(st.warnings.length, 1)
  assert.match(st.warnings[0], /débitos suman 111.11 pero el estado dice 999.99/)
})

test('un total ausente se lee como cero, no como el otro lado', () => {
  // El banco omite la celda cuando el lado es 0.
  const st = parseBscCardStatement([
    ...header(),
    movement('22/06', '22/06', ['PAGO', 'POR', 'BANCANET'], '400.00', CREDIT_X),
    totals('RD$', null, '400.00'),
  ])
  assert.equal(st.warnings.length, 0)
  assert.deepEqual(st.totals, [{ currency: 'DOP', debit: 0, credit: 400 }])
})

test('movimientos sin linea de totales que los cierre se descartan con aviso', () => {
  const st = parseBscCardStatement([
    ...header(),
    movement('02/07', '03/07', ['COMERCIO', 'SINTETICO'], '111.11', DEBIT_X),
  ])
  assert.equal(st.transactions.length, 0)
  assert.match(st.warnings[0], /sin línea de totales/)
})

test('sin encabezado DEBITO/CREDITO falla en vez de adivinar el signo', () => {
  assert.throws(
    () => parseBscCardStatement([line([[404, 'FECHA DE CORTE:']]), line([[556, '23/07/2026']])]),
    StatementParseError,
  )
})

test('sin FECHA DE CORTE falla: no habria con que fechar los movimientos', () => {
  assert.throws(
    () => parseBscCardStatement([line([[33, 'FECHA'], [470, 'DEBITO'], [546, 'CREDITO']])]),
    StatementParseError,
  )
})
