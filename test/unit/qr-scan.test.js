'use strict'
/**
 * parsers/utils/qr-scan.js — render acotado del PDF antes de buscar el QR.
 *
 * Caso real (2026-10-10): una foto larga de iPhone guardada como PDF (página de
 * 1325.61 × 3864.5 pt) se rasterizaba a 300 dpi fijos — 89 Mpx — y pdftoppm
 * moría por timeout en cada reintento, con el event loop bloqueado.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { renderDpiFor, findQrInPdf, MAX_LONG_SIDE_PX } = require('../../parsers/utils/qr-scan')

describe('renderDpiFor', () => {
  test('una hoja normal (carta, A4) sigue a 300 dpi', () => {
    assert.equal(renderDpiFor(612, 792), 300)
    assert.equal(renderDpiFor(595, 842), 300)
  })

  test('la foto larga de iPhone baja a su resolución real (~75 dpi), no 300', () => {
    const dpi = renderDpiFor(1325.61, 3864.5)
    assert.equal(dpi, 74)
    assert.ok((3864.5 / 72) * dpi <= MAX_LONG_SIDE_PX, 'el lado largo no pasa del tope')
  })

  test('orientación indistinta: manda el lado largo', () => {
    assert.equal(renderDpiFor(3864.5, 1325.61), renderDpiFor(1325.61, 3864.5))
  })

  test('nunca baja de 50 dpi, ni con una página absurda', () => {
    assert.equal(renderDpiFor(100, 100000), 50)
  })

  test('tamaño ilegible cae a 300, como antes', () => {
    assert.equal(renderDpiFor(0, 0), 300)
    assert.equal(renderDpiFor(NaN, NaN), 300)
  })
})

describe('findQrInPdf', () => {
  test('es asíncrono: no bloquea el event loop mientras rasteriza', () => {
    const p = findQrInPdf(Buffer.from('%PDF-1.4\n'))
    assert.ok(p instanceof Promise)
    // Un PDF inválido rechaza (pdftoppm falla) en vez de colgar el servicio.
    return p.then(
      (r) => assert.equal(r, null),
      (e) => assert.ok(e instanceof Error),
    )
  })
})
