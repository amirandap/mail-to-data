'use strict'
/**
 * schemas.js — `validateTransaction` sobre la forma REAL que emiten los parsers.
 *
 * El contrato tiene tres piezas que importan:
 *   · una transacción real del pipeline de correo se acepta entera;
 *   · un `tipo` fuera del enum es un ERROR (no un warning);
 *   · una propiedad desconocida es un ERROR (additionalProperties: false),
 *     que es lo que impide que un campo mal escrito viaje en silencio.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const {
  validateTransaction, TX_TIPOS, TX_KINDS, MONEDAS, tipoCheckSql,
} = require('../../schemas')
const { runOnMessage } = require('../../email-parsers/pipeline')
const { EMAIL_HAPPY_PATH } = require('../helpers/fixtures')

/** Transacción real, producida por el pipeline de correo (no escrita a mano). */
function realEmailTransaction() {
  const fx = EMAIL_HAPPY_PATH['scotiabank-tc']
  const { transaction } = runOnMessage({
    from: fx.from, subject: fx.subject, text: fx.text, date: fx.date,
  })
  assert.ok(transaction, 'el fixture debe producir una transacción')
  return transaction
}

describe('schemas.validateTransaction — acepta lo que el sistema emite', () => {
  test('una transacción REAL del pipeline de correo es válida', () => {
    const tx = realEmailTransaction()
    const { valid, errors } = validateTransaction(tx)
    assert.equal(valid, true, `errores: ${JSON.stringify(errors)}`)
  })

  test('una fila de parser de archivo (CSV, con signo indeterminado) es válida', () => {
    const row = {
      fecha: '03/01/2026', fecha_us: '01/03/2026', concepto: 'PAGO PROVEEDOR ZETA',
      monto: -500, moneda: 'DOP', tarjeta_cuenta: '00000177', destino: '',
      total: 8500, banco: 'popular', tipo: 'gasto',
      signo_indeterminado: true, metodo_signo: null,
      warnings: [{ code: 'SIGN_UNDETERMINED', detail: '1 de 3 filas sin signo' }],
    }
    const { valid, errors } = validateTransaction(row)
    assert.equal(valid, true, `errores: ${JSON.stringify(errors)}`)
  })

  test('el mínimo del contrato son fecha, concepto y monto', () => {
    assert.equal(validateTransaction({ fecha: '01/01/2026', concepto: 'X', monto: 1 }).valid, true)
    const faltaMonto = validateTransaction({ fecha: '01/01/2026', concepto: 'X' })
    assert.equal(faltaMonto.valid, false)
    assert.ok(faltaMonto.errors.some(e => e.code === 'required' && e.path === 'monto'))
  })
})

describe('schemas.validateTransaction — rechaza lo que rompe el contrato', () => {
  test('un `tipo` fuera del enum es un ERROR', () => {
    const tx = { ...realEmailTransaction(), tipo: 'inventado' }
    const { valid, errors } = validateTransaction(tx)
    assert.equal(valid, false)
    assert.ok(
      errors.some(e => e.path === 'tipo' && e.code === 'enum'),
      `se esperaba un error de enum en "tipo": ${JSON.stringify(errors)}`,
    )
  })

  test('una propiedad desconocida es un ERROR (additionalProperties: false)', () => {
    const tx = { ...realEmailTransaction(), montoo: 1234 }
    const { valid, errors } = validateTransaction(tx)
    assert.equal(valid, false)
    assert.ok(
      errors.some(e => e.path === 'montoo' && e.code === 'additionalProperties'),
      `se esperaba additionalProperties en "montoo": ${JSON.stringify(errors)}`,
    )
  })

  test('un tipo JSON incorrecto es un ERROR', () => {
    const { valid, errors } = validateTransaction({ fecha: '01/01/2026', concepto: 'X', monto: '1180' })
    assert.equal(valid, false)
    assert.ok(errors.some(e => e.path === 'monto' && e.code === 'type'))
  })

  test('una moneda fuera del enum es un ERROR', () => {
    const { valid } = validateTransaction({ fecha: '01/01/2026', concepto: 'X', monto: 1, moneda: 'RD$' })
    assert.equal(valid, false)
  })

  test('un banco_id que no es canónico es un ERROR (el enum sale de banks.js)', () => {
    const { valid } = validateTransaction({ fecha: '01/01/2026', concepto: 'X', monto: 1, banco_id: 'Popular' })
    assert.equal(valid, false)
  })
})

describe('schemas.validateTransaction — warnings', () => {
  test('`banco` con display name es VÁLIDO pero avisa (los templates de correo emiten "Scotiabank")', () => {
    const tx = realEmailTransaction()
    assert.equal(tx.banco, 'Scotiabank')
    const { valid, warnings } = validateTransaction(tx)
    assert.equal(valid, true)
    assert.ok(warnings.some(w => w.code === 'non-canonical-bank'))
  })

  test('`banco` canónico no produce warning', () => {
    const { warnings } = validateTransaction({ fecha: '01/01/2026', concepto: 'X', monto: 1, banco: 'popular' })
    assert.deepEqual(warnings, [])
  })
})

describe('schemas — constantes derivadas', () => {
  test('TX_TIPOS incluye `nomina`, que es lo que `tipo === "ingreso"` perdía', () => {
    assert.deepEqual(TX_TIPOS, ['gasto', 'ingreso', 'transferencia', 'nomina'])
  })

  test('tipoCheckSql se deriva de TX_TIPOS', () => {
    const sql = tipoCheckSql('tipo')
    for (const t of TX_TIPOS) assert.ok(sql.includes(`'${t}'`))
  })

  test('TX_KINDS distingue transacción de aviso de estado', () => {
    assert.deepEqual(TX_KINDS, ['transaction', 'statement'])
  })

  test('MONEDAS es la lista cerrada del enum', () => {
    assert.deepEqual(MONEDAS, ['DOP', 'USD', 'EUR'])
  })
})
