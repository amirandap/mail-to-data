'use strict'
/**
 * banks.js — identidad bancaria canónica y compuerta anti-suplantación.
 *
 * La sección `bankFromEmail` es una prueba de SEGURIDAD, no de formato: es el
 * control que impide inyectar una transacción falsa mandando un correo desde
 * una cuenta gratuita con el nombre del banco en el display name.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const {
  BANKS, BANK_IDS, SUPPORTED_BANK_IDS,
  bankId, bankDisplayName, resolveBank, isSupported,
  fromDomain, bankFromEmail,
} = require('../../banks')

describe('banks.bankId — un banco, un valor', () => {
  test('REGRESIÓN: el mismo banco escrito de tres formas da UN solo id (antes emitía "popular", "Popular" y "Banco Popular Dominicano" en el mismo campo)', () => {
    assert.equal(bankId('popular'), 'popular')
    assert.equal(bankId('Popular'), 'popular')
    assert.equal(bankId('Banco Popular Dominicano'), 'popular')
    assert.equal(
      new Set(['popular', 'Popular', 'Banco Popular Dominicano'].map(bankId)).size,
      1,
      'agrupar por `banco` debe dar UN grupo por banco, no tres',
    )
  })

  test('REGRESIÓN: banreservas se escribía "banreservas" en un template y "Banreservas" en otro', () => {
    assert.equal(bankId('banreservas'), 'banreservas')
    assert.equal(bankId('Banreservas'), 'banreservas')
    assert.equal(bankId('Banco de Reservas'), 'banreservas')
  })

  test('alias y acentos resuelven al id canónico', () => {
    assert.equal(bankId('bpd'), 'popular')
    assert.equal(bankId('Scotia'), 'scotiabank')
    assert.equal(bankId('amex'), 'scotiabank')
    assert.equal(bankId('Asociación Popular de Ahorros y Préstamos'), 'apap')
    assert.equal(bankId('Banco BHD León'), 'bhd')
  })

  test('el alias más largo gana sobre el más corto ("banco bhd leon" sobre "bhd")', () => {
    assert.equal(bankId('Banco BHD Leon'), 'bhd')
    assert.equal(bankId('BHD'), 'bhd')
  })

  test('un banco desconocido devuelve null, no un slug inventado', () => {
    assert.equal(bankId('Entidad Financiera Del Norte'), null)
    assert.equal(bankId(''), null)
    assert.equal(bankId(null), null)
    assert.equal(bankDisplayName('nope'), null)
    assert.equal(resolveBank('nope'), null)
  })

  test('la coincidencia por CONTENCIÓN es deliberada: resuelve el bloque de cabecera de un CSV', () => {
    // extractBanco() de csv-utils.js le pasa varias líneas de cabecera juntas.
    assert.equal(bankId('Estado de cuenta - Banco Popular Dominicano - Enero 2026'), 'popular')
  })

  test('bankDisplayName y resolveBank devuelven la entrada canónica', () => {
    assert.equal(bankDisplayName('bpd'), 'Banco Popular Dominicano')
    assert.equal(resolveBank('scotia').id, 'scotiabank')
  })
})

describe('banks.isSupported — soporte honesto', () => {
  test('REGRESIÓN: isSupported("Banco BHD Leon") === false — reconocido por nombre, SIN parser (antes un CSV de BHD se parseaba como Popular)', () => {
    assert.equal(bankId('Banco BHD Leon'), 'bhd', 'se reconoce el nombre…')
    assert.equal(isSupported('Banco BHD Leon'), false, '…pero NO se declara soporte')
  })

  test('los cuatro bancos sin parser están declarados y ninguno es "supported"', () => {
    for (const id of ['bhd', 'caribe', 'apap', 'citibank']) {
      assert.ok(BANK_IDS.includes(id), `${id} debe estar en el registro`)
      assert.equal(isSupported(id), false, `${id} no tiene parser`)
    }
  })

  test('popular/scotiabank/banreservas/blh/promerica/banesco/santacruz tienen parser', () => {
    assert.deepEqual(SUPPORTED_BANK_IDS, ['popular', 'scotiabank', 'banreservas', 'blh', 'promerica', 'banesco', 'santacruz'])
    assert.ok(SUPPORTED_BANK_IDS.every(id => BANK_IDS.includes(id)))
  })

  test('un banco desconocido no es "supported"', () => {
    assert.equal(isSupported('Banco Inexistente'), false)
  })
})

describe('banks.fromDomain — el dominio REAL, ignorando el display name', () => {
  test('extrae lo que va tras la última @ de la dirección entre <>', () => {
    assert.equal(fromDomain('"Alertas" <alertas@scotiabank.com>'), 'scotiabank.com')
    assert.equal(fromDomain('alertas@scotiabank.com'), 'scotiabank.com')
    assert.equal(fromDomain('NOTIFICACIONES@POPULARENLINEA.COM'), 'popularenlinea.com')
  })

  test('el display name NUNCA aporta dominio', () => {
    assert.equal(fromDomain('"scotiabank.com" <attacker@gmail.com>'), 'gmail.com')
  })

  test('sin @ no hay dominio', () => {
    assert.equal(fromDomain('scotiabank.com'), '')
    assert.equal(fromDomain(''), '')
    assert.equal(fromDomain(null), '')
  })
})

describe('banks.bankFromEmail — anti-suplantación (vector de fraude por "pago falso")', () => {
  // Si alguien revierte esto, se pueden inyectar transacciones falsas mandando
  // un correo desde una cuenta gratuita. Cada caso rechazado pasaba el filtro
  // viejo, que hacía `from.toLowerCase().includes(dominio)` sobre la cabecera
  // COMPLETA, display name incluido.
  const RECHAZADOS = [
    ['display name con el dominio del banco', '"scotiabank.com" <attacker@gmail.com>'],
    ['sufijo no anclado',                     'attacker@scotiabank.com.evil.ru'],
    ['dominio que CONTIENE el del banco',     'noreply@notbanreservas.com.mx'],
  ]

  for (const [caso, from] of RECHAZADOS) {
    test(`RECHAZA (${caso}): ${from}`, () => {
      assert.equal(bankFromEmail(from), null, `${from} NO es un banco`)
    })
  }

  const ACEPTADOS = [
    ['dominio exacto',            'legit@scotiabank.com',            'scotiabank'],
    ['subdominio del banco',      'alertas@caribe.scotiabank.com',   'scotiabank'],
    ['subdominio de banreservas', 'x@tubanco.banreservas.com',       'banreservas'],
    ['segundo dominio de Popular','n@bpd.com.do',                    'popular'],
  ]

  for (const [caso, from, esperado] of ACEPTADOS) {
    test(`ACEPTA (${caso}): ${from} → ${esperado}`, () => {
      const bank = bankFromEmail(from)
      assert.ok(bank, `${from} debe resolver a un banco`)
      assert.equal(bank.id, esperado)
    })
  }

  test('la comparación es por sufijo ANCLADO en un punto, no por substring', () => {
    assert.equal(bankFromEmail('x@evilscotiabank.com'), null)
    assert.equal(bankFromEmail('x@scotiabank.com.co'), null)
    assert.equal(bankFromEmail('x@sub.sub.scotiabank.com').id, 'scotiabank')
  })

  test('los bancos sin parser no declaran dominios de correo (no hay forma de suplantarlos)', () => {
    for (const bank of BANKS.filter(b => !b.supported)) {
      assert.deepEqual(bank.emailDomains, [], `${bank.id} no debe declarar dominios`)
    }
  })
})
