'use strict'
/**
 * Scotiabank — Uso/Autorización de tarjeta de crédito.
 * Subject: "Uso de tarjeta de crédito"
 *          "Autorización sin tarjeta de crédito presente"
 * From:    alertas@scotiabank.com
 *
 * Body pattern:
 *   Se realizó una autorización por un monto de $890.00 DOP en COMERCIO EJEMPLO
 *   con su Tarjeta de Crédito Scotiabank ***1111 a las 02:08 pm AST
 *
 * Notas:
 *  - La regex de monto no contemplaba el prefijo `US$`, así que
 *    "monto de US$45.00 en AMAZON" no producía transacción: TODAS las compras
 *    internacionales se perdían en silencio. Ahora acepta `RD$`/`US$`/`$`.
 *  - Una autorización DECLINADA se registraba como gasto real. La guarda
 *    ahora es única y obligatoria para los ocho templates (`_helpers.isDeclined`).
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'scotiabank-tc',
  banco:       'Scotiabank',
  priority:    50,
  description: 'Scotiabank — autorización con tarjeta de crédito',

  bank:       'scotiabank',
  subjectAny: ['uso de tarjeta', 'autorizaci'],

  tipo:             'gasto',
  flujo:        'debito',
  conceptoFallback: 'Consumo TC Scotiabank',

  extract(t) {
    let monto = null, monedaTok = '', comercio = null, last4 = null

    const m = t.match(/monto de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?\s+en\s+([^|]{1,120}?)\s+con su Tarjeta de Cr[eé]dito Scotiabank\s*[*_]{0,12}\s*(\d{4})\b/i)
    if (m) {
      monto     = m[1]
      monedaTok = `${m[1]} ${m[2] || ''}`
      comercio  = m[3]
      last4     = m[4]
    } else {
      const m2 = t.match(/monto de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
        || t.match(/((?:RD|US)?\$\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
      if (m2) { monto = m2[1]; monedaTok = `${m2[1]} ${m2[2] || ''}` }
      last4    = h.extractLast4(t)
      comercio = (t.match(/\ben\s+([^|]{1,120}?)\s+con\s+su\b/i) || [])[1] || null
    }

    if (monto == null) return null

    return {
      monto,
      moneda:         h.detectMoneda(monedaTok),
      concepto:       comercio,
      tarjeta_cuenta: last4 || null,
    }
  },
})
