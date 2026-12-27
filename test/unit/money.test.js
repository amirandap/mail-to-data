'use strict'
/**
 * money.js — fuente única de parseo y redondeo de dinero.
 *
 * Cada prueba de esta sección corresponde a un bug REAL que se corrigió al
 * unificar las siete implementaciones divergentes de `parseMonto`. Si alguien
 * revierte el arreglo, la prueba que lo nombra falla.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { parseMonto, round2, toCents, fromCents, sumMontos } = require('../../money')

describe('money.parseMonto — regresiones', () => {
  test('REGRESIÓN: parseMonto("1,180.00") === 1180 (parseFloat daba 1: una factura de RD$1.180 se guardaba como RD$1)', () => {
    assert.equal(parseMonto('1,180.00'), 1180)
  })

  test('REGRESIÓN: parseMonto("45,250") === 45250 (antes 45.250: una nómina de RD$45,250 se registraba como RD$45,25)', () => {
    assert.equal(parseMonto('45,250'), 45250)
  })

  test('REGRESIÓN: convención europea "1.234,56" === 1234.56 (antes 1.23456 en varias copias)', () => {
    assert.equal(parseMonto('1.234,56'), 1234.56)
  })

  test('REGRESIÓN: paréntesis contables "(1,234.56)" === -1234.56 (antes null en todas)', () => {
    assert.equal(parseMonto('(1,234.56)'), -1234.56)
  })

  test('REGRESIÓN: sufijo CR es crédito y DB es débito (antes se perdía el marcador)', () => {
    assert.equal(parseMonto('1,234.56 CR'), 1234.56)
    assert.equal(parseMonto('1,234.56 DB'), -1234.56)
  })

  test('REGRESIÓN: parseMonto(0) === 0 (antes null, porque 0 es falsy — un reverso de RD$0.00 es un monto legítimo)', () => {
    assert.equal(parseMonto(0), 0)
    assert.equal(parseMonto('0.00'), 0)
    assert.equal(parseMonto('0'), 0)
  })

  test('REGRESIÓN: parseMonto("12.34xyz") === null (antes devolvía 12.34: aceptaba basura)', () => {
    assert.equal(parseMonto('12.34xyz'), null)
    assert.equal(parseMonto('12,34 pesos'), null)
    assert.equal(parseMonto('abc'), null)
  })
})

describe('money.parseMonto — casos de formato', () => {
  test('un separador seguido de 3 dígitos es de MILES; de otra longitud, decimal', () => {
    assert.equal(parseMonto('45,250'), 45250)
    assert.equal(parseMonto('45.250'), 45250)
    assert.equal(parseMonto('94,06'), 94.06)
    assert.equal(parseMonto('1,2345'), 1.2345)
  })

  test('prefijos de moneda dominicanos', () => {
    assert.equal(parseMonto('RD$ 1,180.00'), 1180)
    assert.equal(parseMonto('RD$1,180.00'), 1180)
    assert.equal(parseMonto('US$45.00'), 45)
    assert.equal(parseMonto('DOP 1,500.00'), 1500)
    assert.equal(parseMonto('$890.00'), 890)
  })

  test('signos explícitos', () => {
    assert.equal(parseMonto('-500'), -500)
    assert.equal(parseMonto('+500'), 500)
    assert.equal(parseMonto('500-'), -500)
    assert.equal(parseMonto('(500) '), -500)
  })

  test('un Number entra tal cual; los no finitos y los vacíos son null', () => {
    assert.equal(parseMonto(1234.56), 1234.56)
    assert.equal(parseMonto(-1), -1)
    assert.equal(parseMonto(NaN), null)
    assert.equal(parseMonto(Infinity), null)
    assert.equal(parseMonto(null), null)
    assert.equal(parseMonto(undefined), null)
    assert.equal(parseMonto(''), null)
    assert.equal(parseMonto('   '), null)
  })
})

describe('money.round2 / toCents / fromCents / sumMontos', () => {
  test('REGRESIÓN: round2(1.005) === 1.01 (antes 1, porque 1.005*100 === 100.49999999999999)', () => {
    assert.equal(round2(1.005), 1.01)
    assert.equal(Math.round(1.005 * 100) / 100, 1) // la implementación ingenua, documentada
  })

  test('round2 conserva el signo y es simétrico', () => {
    assert.equal(round2(-1.005), -1.01)
    assert.equal(round2(2.675), 2.68)
    assert.equal(round2(0), 0)
    assert.equal(round2(1180), 1180)
  })

  test('REGRESIÓN: sumMontos([0.1, 0.2]) === 0.3 (0.1 + 0.2 === 0.30000000000000004)', () => {
    assert.equal(sumMontos([0.1, 0.2]), 0.3)
    assert.notEqual(0.1 + 0.2, 0.3) // el problema que sumMontos evita
  })

  test('sumMontos acumula en centavos y salta los no finitos', () => {
    assert.equal(sumMontos([0.1, 0.2, 0.3]), 0.6)
    assert.equal(sumMontos([1180, -1180]), 0)
    assert.equal(sumMontos([1.005, 1.005]), 2.02)
    assert.equal(sumMontos([100, NaN, 50]), 150)
    assert.equal(sumMontos([]), 0)
  })

  test('toCents / fromCents son la representación exacta para aritmética', () => {
    assert.equal(toCents(1.005), 101)
    assert.equal(toCents(-0.1), -10)
    assert.equal(toCents(1180), 118000)
    assert.equal(fromCents(30), 0.3)
    assert.equal(fromCents(118000), 1180)
    assert.equal(fromCents(1.5), null) // sólo enteros
    assert.equal(toCents(NaN), null)
  })
})
