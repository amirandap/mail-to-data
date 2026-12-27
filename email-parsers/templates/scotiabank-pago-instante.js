'use strict'
/**
 * Scotiabank — Pago al Instante RECIBIDO (crédito a cuenta).
 * Subject: "Pago al Instante recibido"
 * From:    alertas@scotiabank.com
 *
 * Body pattern:
 *   Ha recibido un crédito a su cuenta ***4444 por un Pago al Instante
 *   realizado desde Banco del Reservas por valor de $210,000.00 DOP.
 *
 * ── Correcciones ────────────────────────────────────────────────────────────
 * 1. `detect` sólo exigía el asunto 'pago al instante' (NO la palabra
 *    "recibido") y `parse` devolvía `Math.abs(monto)` con `tipo:'ingreso'`
 *    incondicionalmente: un aviso de pago ENVIADO de RD$50,000 salía como
 *    +50,000 con un concepto que decía "recibido". Ahora la dirección la
 *    declara el cuerpo (`_helpers.flujoDelCuerpo`) y este template sólo
 *    acepta los créditos; el saliente vive en su propio archivo hermano.
 * 2. La regex era `cuenta\s*\*+\s*(\d{4})[\s\S]*?desde\s+(.+?)\s+por valor de…`
 *    — `[\s\S]*?` y `(.+?)` anidados, comportamiento cuadrático: 633 ms con
 *    8.000 repeticiones. Ahora son tres capturas independientes y acotadas.
 * 3. El ORIGEN del pago se guardaba en el campo `destino`. Va en `origen`.
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'scotiabank-pago-instante',
  banco:       'Scotiabank',
  priority:    60,
  description: 'Scotiabank — Pago al Instante recibido (crédito a cuenta)',

  bank:    'scotiabank',
  subject: ['pago al instante'],
  body:    [h.CREDITO_RE],

  tipo:             'ingreso',
  flujo:        'credito',
  conceptoFallback: 'Pago al Instante recibido',

  extract(t) {
    // La dirección la manda el cuerpo, nunca el asunto ni una suposición.
    if (h.flujoDelCuerpo(t) !== 'credito') return null

    const last4  = (t.match(/cuenta\s*[*_]{0,12}\s*(\d{4})\b/i) || [])[1] || h.extractLast4(t)
    const origen = h.cleanField((t.match(/desde\s+([^|]{1,80}?)\s+por\s+valor\s+de/i) || [])[1])

    const mMonto = t.match(/por\s+valor\s+de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
      || t.match(/((?:RD|US)?\$\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
    if (!mMonto) return null

    return {
      monto:    mMonto[1],
      moneda:   h.detectMoneda(`${mMonto[1]} ${mMonto[2] || ''}`),
      concepto: origen ? `Pago al Instante recibido desde ${origen}` : null,
      tarjeta_cuenta: last4 || null,
      origen,
      destino:  null,
    }
  },
})
