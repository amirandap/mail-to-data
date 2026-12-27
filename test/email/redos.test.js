'use strict'
/**
 * email-parsers — ReDoS.
 *
 * `banreservas-recibo` capturaba Origen/Destino con
 *     `Origen:\s*\|?\s*(.+?)(?:\s*\|\s*)+(?:Destino:|$)`
 * — un cuantificador ANIDADO con `\s*` ambiguo dentro. `htmlToText` convierte
 * cada `</td>` en " | ", así que CUALQUIER tabla HTML lo alimentaba: 24 pipes
 * en 57 bytes tardaban 3.872 ms, y el coste se cuadruplicaba cada 2 pipes.
 * Node es monohilo: un solo POST congelaba el servicio entero.
 *
 * El presupuesto de 500 ms es holgado a propósito (un CI compartido es lento);
 * lo que la prueba detecta es el salto de órdenes de magnitud, no los
 * milisegundos. Con el backtracking catastrófico de vuelta, 2.000 pipes no
 * terminan ni en la vida útil del proceso.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { runOnMessage } = require('../../email-parsers/pipeline')
const h = require('../../email-parsers/templates/_helpers')

const PRESUPUESTO_MS = 500

/** Mide una llamada síncrona en milisegundos. */
function ms(fn) {
  const t0 = process.hrtime.bigint()
  const value = fn()
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, value }
}

describe('email — ReDoS en las capturas de Origen/Destino', () => {
  test(`REGRESIÓN: 2.000 pipes se resuelven en menos de ${PRESUPUESTO_MS} ms (antes 24 pipes tardaban 3.872 ms y cuadruplicaban cada 2)`, () => {
    const cuerpo = 'Origen: ' + '| '.repeat(2000) + 'texto final'
    const r = ms(() => runOnMessage({
      from:    'NotificacionesTuBancoApp@banreservas.com',
      subject: 'Recibo de la transacción',
      text:    cuerpo,
      date:    '2026-04-26T18:56:00-04:00',
    }))
    assert.ok(
      r.ms < PRESUPUESTO_MS,
      `tardó ${r.ms.toFixed(1)} ms (presupuesto ${PRESUPUESTO_MS} ms): el backtracking catastrófico volvió`,
    )
  })

  test('lo mismo con Destino, y con los pipes ENTRE las dos etiquetas', () => {
    const cuerpo = 'Origen: ' + '| '.repeat(2000) + ' Destino: ' + '| '.repeat(2000) + 'fin'
    const r = ms(() => runOnMessage({
      from:    'NotificacionesTuBancoApp@banreservas.com',
      subject: 'Recibo de la transacción',
      text:    cuerpo,
      date:    '2026-04-26T18:56:00-04:00',
    }))
    assert.ok(r.ms < PRESUPUESTO_MS, `tardó ${r.ms.toFixed(1)} ms`)
  })

  test('el coste crece LINEALMENTE con el número de pipes, no exponencialmente', () => {
    const medir = (n) => ms(() => runOnMessage({
      from:    'NotificacionesTuBancoApp@banreservas.com',
      subject: 'Recibo de la transacción',
      text:    'Origen: ' + '| '.repeat(n) + 'texto final',
      date:    '2026-04-26T18:56:00-04:00',
    })).ms

    medir(50) // calentamiento del JIT
    const chico  = Math.max(medir(50), 0.05)
    const grande = medir(400)
    assert.ok(
      grande < chico * 100,
      `8× más pipes multiplicó el tiempo por ${(grande / chico).toFixed(1)} (${chico.toFixed(2)} → ${grande.toFixed(2)} ms): eso es crecimiento exponencial`,
    )
  })
})

describe('email — techos de coste de _helpers', () => {
  test('un HTML enorme lleno de etiquetas sin cerrar no es cuadrático', () => {
    const html = '<style'.repeat(20000)
    const r = ms(() => h.htmlToText(html))
    assert.ok(r.ms < PRESUPUESTO_MS, `htmlToText tardó ${r.ms.toFixed(1)} ms`)
  })

  test('una corrida larga de asteriscos sin dígitos detrás no dispara extractLast4', () => {
    const r = ms(() => h.extractLast4('terminada en ' + '*'.repeat(50000)))
    assert.ok(r.ms < PRESUPUESTO_MS, `extractLast4 tardó ${r.ms.toFixed(1)} ms`)
    assert.equal(r.value, null)
  })

  test('el cuerpo se trunca por construcción: ninguna regex ve más de MAX_BODY_CHARS', () => {
    const largo = 'x'.repeat(h.MAX_BODY_CHARS * 3)
    const variantes = h.bodyOneLineVariants({ text: largo })
    assert.ok(variantes.every(v => v.length <= h.MAX_BODY_CHARS))
  })

  test('el HTML se trunca ANTES de convertirse a texto', () => {
    assert.ok(h.MAX_HTML_CHARS > 0)
    const r = ms(() => h.htmlToText('<div>' + 'a'.repeat(h.MAX_HTML_CHARS * 2) + '</div>'))
    assert.ok(r.ms < PRESUPUESTO_MS)
    assert.ok(r.value.length <= h.MAX_HTML_CHARS)
  })
})
