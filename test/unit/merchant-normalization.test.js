'use strict'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const { normalizeConcepto } = require('../../parsers/utils/common')

describe('normalizeConcepto — palabras completas de comercio', () => {
  for (const description of [
    'TRANSFERENCIA DE LAUBERTO SINTETICO',
    'PAGO A HUBERTO SINTETICO',
    'LAUBER*EATS SINTETICO',
  ]) {
    test(`no confunde otro nombre con Uber: ${description}`, () => {
      assert.equal(normalizeConcepto(description), description)
    })
  }

  for (const [description, expected] of [
    ['UBER *TRIP', 'Uber'],
    ['PAYPAL *UBER BV', 'Uber'],
    ['uber.com', 'Uber'],
    ['UBER*EATS', 'Uber Eats'],
    ['UBER EATS HELP.UBER.COM', 'Uber Eats'],
    ['UBER *ONE', 'Uber One'],
    ['UBER*EATSIDE SINTETICO', 'Uber'],
  ]) {
    test(`conserva la normalización de ${description}`, () => {
      assert.equal(normalizeConcepto(description), expected)
    })
  }
})
