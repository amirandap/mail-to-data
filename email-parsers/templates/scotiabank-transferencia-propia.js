'use strict'
/**
 * Scotiabank — Transferencia entre cuentas propias.
 * Subject: "Transferencias a cuentas propias"
 * From:    alertas@scotiabank.com
 *
 * Body pattern:
 *   Se realizó una transferencia por un monto de $30,000.00 DOP
 *   desde la cuenta terminada en ***4444
 *   hasta Tarjeta de Crédito ***1111 a las 08:00 am AST.
 *
 * El monto se ancla a "monto de" en vez de tomar el primer `$...` del cuerpo:
 * una preposición suelta capturaba cualquier cifra del pie de página.
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'scotiabank-transferencia-propia',
  banco:       'Scotiabank',
  priority:    55,
  description: 'Scotiabank — transferencia entre cuentas propias',

  bank:    'scotiabank',
  subject: ['transferencias a cuentas propias'],

  tipo:             'transferencia',
  flujo:        'debito',
  conceptoFallback: 'Transferencia Scotiabank propia',

  extract(t) {
    const mM = t.match(/monto de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
      || t.match(/((?:RD|US)?\$\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
    if (!mM) return null

    const origLast4 = (t.match(/cuenta terminada en\s*[*_]{0,12}\s*(\d{4})\b/i) || [])[1] || null

    const destMatch = t.match(/hasta\s+([^|]{1,60}?)\s*[*_]{1,12}\s*(\d{4})\b/i)
    let destLabel = null, destLast4 = null
    if (destMatch) {
      destLabel = h.cleanField(destMatch[1])     // p. ej. "Tarjeta de Crédito"
      destLast4 = destMatch[2]
    } else {
      destLast4 = h.extractLast4(t.replace(/cuenta terminada en\s*[*_]{0,12}\s*\d{4}/i, ''))
    }

    return {
      monto:          mM[1],
      moneda:         h.detectMoneda(`${mM[1]} ${mM[2] || ''}`),
      concepto:       destLast4 ? `Transferencia a ${destLabel || 'cuenta'} ***${destLast4}` : null,
      tarjeta_cuenta: origLast4,
      destino:        destLast4 ? `${destLabel || 'Cuenta'} ***${destLast4}` : null,
    }
  },
})
