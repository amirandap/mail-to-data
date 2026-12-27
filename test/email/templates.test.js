'use strict'
/**
 * email-parsers/templates — el happy path de los NUEVE templates.
 *
 * Los fixtures (test/helpers/fixtures.js → EMAIL_HAPPY_PATH) están copiados del
 * bloque "Body pattern" de la cabecera de cada template, con nombres y números
 * inventados. Es la documentación del propio código usada como contrato.
 *
 * Lo que blinda:
 *   · los nueve emiten EXACTAMENTE el mismo conjunto de claves (TX_KEYS);
 *   · cada uno lo reconoce SU template, no el del vecino;
 *   · el signo lo decide `flujo`, nunca un `Math.abs` local.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { runOnMessage, listTemplates, duplicatePriorities, detectTemplates } = require('../../email-parsers/pipeline')
const { TX_KEYS } = require('../../email-parsers/templates/_helpers')
const { EMAIL_HAPPY_PATH } = require('../helpers/fixtures')

const IDS = Object.keys(EMAIL_HAPPY_PATH)

const run = (fx) => runOnMessage({
  from: fx.from, subject: fx.subject, text: fx.text, date: fx.date,
})

describe('email — el registro de templates', () => {
  test('hay exactamente nueve templates cargados y hay un fixture para cada uno', () => {
    const cargados = listTemplates().map(t => t.id).sort()
    assert.equal(cargados.length, 9)
    assert.deepEqual(cargados, [...IDS].sort(), 'todo template debe tener su fixture del happy path')
  })

  test('ningún template quedó fuera por un error de carga', () => {
    const { loadErrors } = require('../../email-parsers/pipeline')
    assert.deepEqual(loadErrors, [], 'un template roto desaparece del pipeline en silencio')
  })

  test('REGRESIÓN: las prioridades son ÚNICAS (con empate, el orden lo decidía readdirSync y dos despliegues daban signos opuestos)', () => {
    assert.deepEqual(duplicatePriorities(), [])
  })

  test('todo template declara banco y banco_id canónico', () => {
    const { BANK_IDS } = require('../../banks')
    for (const t of listTemplates()) {
      assert.ok(t.banco, `${t.id} sin banco`)
      assert.ok(BANK_IDS.includes(t.banco_id), `${t.id} tiene banco_id no canónico: ${t.banco_id}`)
    }
  })
})

describe('email — los nueve templates emiten el MISMO shape', () => {
  for (const id of IDS) {
    test(`${id}: reconoce su correo y emite las ${TX_KEYS.length} claves de TX_KEYS`, () => {
      const fx = EMAIL_HAPPY_PATH[id]
      const r  = run(fx)

      assert.ok(r.transaction, `${id} no emitió transacción. reason=${r.reason || r.error || '-'}`)
      assert.equal(r.template.id, id, 'debe ganarlo SU template')
      assert.deepEqual(
        Object.keys(r.transaction), TX_KEYS,
        `${id} emite un shape distinto: la divergencia entre templates es justo lo que buildTransaction impide`,
      )
      assert.equal(r.transaction.kind, 'transaction')
    })
  }

  test('el shape es idéntico entre los nueve, clave por clave y en el mismo orden', () => {
    const shapes = IDS.map(id => JSON.stringify(Object.keys(run(EMAIL_HAPPY_PATH[id]).transaction)))
    assert.equal(new Set(shapes).size, 1, `nueve templates, ${new Set(shapes).size} shapes distintos`)
  })
})

describe('email — monto, signo y clasificación por template', () => {
  for (const id of IDS) {
    test(`${id}: monto/moneda/tipo/flujo/banco_id según su cabecera documentada`, () => {
      const fx = EMAIL_HAPPY_PATH[id]
      const tx = run(fx).transaction
      assert.equal(tx.monto,    fx.expect.monto,    'monto')
      assert.equal(tx.moneda,   fx.expect.moneda,   'moneda')
      assert.equal(tx.tipo,     fx.expect.tipo,     'tipo')
      assert.equal(tx.flujo,    fx.expect.flujo,    'flujo')
      assert.equal(tx.banco_id, fx.expect.banco_id, 'banco_id')
    })
  }

  test('el signo de `monto` SIEMPRE se deriva de `flujo` (ningún template escribe Math.abs)', () => {
    for (const id of IDS) {
      const tx = run(EMAIL_HAPPY_PATH[id]).transaction
      if (tx.flujo === 'credito') assert.ok(tx.monto >= 0, `${id}: crédito con monto negativo`)
      else                        assert.ok(tx.monto <= 0, `${id}: débito con monto positivo`)
    }
  })

  test('REGRESIÓN: Pago al Instante ENVIADO → monto negativo y flujo "debito" (antes +50.000 con tipo "ingreso" y un concepto que decía "recibido")', () => {
    const tx = run(EMAIL_HAPPY_PATH['scotiabank-pago-instante-saliente']).transaction
    assert.equal(tx.monto, -50000)
    assert.equal(tx.flujo, 'debito')
    assert.equal(tx.tipo, 'transferencia')
    assert.ok(!/recibid/i.test(tx.concepto), `el concepto no puede decir "recibido": "${tx.concepto}"`)
    assert.match(tx.concepto, /enviado|a NOMBRE BENEFICIARIO/i)
  })

  test('el hermano RECIBIDO sigue siendo crédito: los dos sentidos conviven', () => {
    const tx = run(EMAIL_HAPPY_PATH['scotiabank-pago-instante']).transaction
    assert.equal(tx.monto, 210000)
    assert.equal(tx.flujo, 'credito')
    assert.equal(tx.origen, 'BANCO SINTETICO', 'el ORIGEN del pago va en `origen`, no en `destino`')
    assert.equal(tx.destino, null)
  })

  test('REGRESIÓN: la nómina no toma el "24" de "disponible por 24 horas" que aparece ANTES del monto real', () => {
    const fx = EMAIL_HAPPY_PATH['banreservas-nomina']
    const tx = run({
      ...fx,
      text: 'Este mensaje estará disponible por 24 horas. ' + fx.text,
    }).transaction
    assert.ok(tx, 'la nómina debe seguir reconociéndose')
    assert.equal(tx.monto, 45250, 'el monto se ancla a la frase de nómina, no a cualquier "por N"')
    assert.notEqual(tx.monto, 24)
  })

  test('REGRESIÓN: "presenta un débito de nómina" es EGRESO, no ingreso (una empresa que PAGA nómina)', () => {
    const tx = run({
      ...EMAIL_HAPPY_PATH['banreservas-nomina'],
      text: 'Su cuenta **2222, presenta un débito de nómina por DOP 45,250.00 el 23 Mar11:58',
    }).transaction
    assert.equal(tx.monto, -45250)
    assert.equal(tx.flujo, 'debito')
  })

  test('REGRESIÓN: "45,250.00" es 45.250 pesos, no 45,25 (el bug de _helpers.parseMonto)', () => {
    const tx = run(EMAIL_HAPPY_PATH['banreservas-nomina']).transaction
    assert.equal(tx.monto, 45250)
  })

  test('REGRESIÓN: el asunto se compara SIN acentos ("Notificacion de Consumo" debe casar)', () => {
    const fx = EMAIL_HAPPY_PATH['popular-consumo']
    for (const subject of ['Notificacion de Consumo', 'Notificación de Consumo', 'NOTIFICACION DE CONSUMO']) {
      const r = run({ ...fx, subject })
      assert.ok(r.transaction, `el asunto "${subject}" debe reconocerse`)
      assert.equal(r.template.id, 'popular-consumo')
    }
  })

  test('REGRESIÓN: una compra internacional en US$ produce transacción (la regex de monto no contemplaba US$)', () => {
    const tx = run({
      ...EMAIL_HAPPY_PATH['scotiabank-tc'],
      text: 'Se realizó una autorización por un monto de US$45.00 en TIENDA INTERNACIONAL ' +
            'con su Tarjeta de Crédito Scotiabank ***1111 a las 02:08 pm AST',
    }).transaction
    assert.ok(tx, 'antes TODAS las compras internacionales se perdían en silencio')
    assert.equal(tx.monto, -45)
    assert.equal(tx.moneda, 'USD')
  })
})

describe('email — idempotencia y unicidad del template ganador', () => {
  test('`id_externo` es estable entre ejecuciones (un reintento de n8n no duplica la transacción)', () => {
    for (const id of IDS) {
      const a = run(EMAIL_HAPPY_PATH[id]).transaction
      const b = run(EMAIL_HAPPY_PATH[id]).transaction
      assert.equal(a.id_externo, b.id_externo, `${id}: id_externo inestable`)
      assert.match(a.id_externo, /^[0-9a-f]{32}$/)
    }
  })

  test('`id_externo` distingue dos transacciones distintas', () => {
    const a = run(EMAIL_HAPPY_PATH['scotiabank-tc']).transaction
    const b = run({
      ...EMAIL_HAPPY_PATH['scotiabank-tc'],
      text: EMAIL_HAPPY_PATH['scotiabank-tc'].text.replace('$890.00', '$891.00'),
    }).transaction
    assert.notEqual(a.id_externo, b.id_externo)
  })

  test('si más de un template reconoce el correo se AVISA (dos templates pueden dar signos opuestos)', () => {
    for (const id of IDS) {
      const fx = EMAIL_HAPPY_PATH[id]
      const matches = detectTemplates({ from: fx.from, subject: fx.subject, text: fx.text, date: fx.date }, null)
      const r = run(fx)
      if (matches.length > 1) {
        assert.ok(
          r.warnings.some(w => w.code === 'MULTIPLE_TEMPLATES'),
          `${id}: ${matches.length} templates coinciden y no se avisó`,
        )
      }
      assert.equal(matches[0].id, id, `${id}: debe ganar por prioridad`)
    }
  })
})
