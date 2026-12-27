'use strict'
/**
 * Scotiabank — Pago al Instante ENVIADO (débito de cuenta).
 * Subject: "Pago al Instante enviado" / "Pago al Instante"
 * From:    alertas@scotiabank.com
 *
 * Body pattern:
 *   Se ha realizado un Pago al Instante desde su cuenta ***4444
 *   por valor de $50,000.00 DOP a favor de JUAN PEREZ.
 *
 * Este template faltaba: Scotiabank y Popular se trataban con criterios
 * opuestos. Popular tenía su saliente (`popular-pago-instante-saliente`, que
 * exige 'enviada' y devuelve negativo) mientras el de Scotiabank asumía que
 * TODO "Pago al Instante" era un ingreso. Un pago enviado de RD$50,000
 * entraba en la contabilidad como +50,000 en vez de −50,000: RD$100,000 de
 * error por correo.
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'scotiabank-pago-instante-saliente',
  banco:       'Scotiabank',
  priority:    58,
  description: 'Scotiabank — Pago al Instante enviado (débito de cuenta)',

  bank:    'scotiabank',
  subject: ['pago al instante'],
  body:    [h.DEBITO_RE],

  tipo:             'transferencia',
  flujo:        'debito',
  conceptoFallback: 'Pago al Instante enviado',

  extract(t) {
    if (h.flujoDelCuerpo(t) !== 'debito') return null

    const last4 = (t.match(/cuenta\s*[*_]{0,12}\s*(\d{4})\b/i) || [])[1] || h.extractLast4(t)
    const dest  = h.cleanField(
      (t.match(/a\s+favor\s+de\s+([^|]{1,80}?)(?:\s+por\s+valor|\s*[.,]|\s*$)/i) || [])[1] ||
      (t.match(/(?:hacia|a\s+la\s+cuenta\s+de)\s+([^|]{1,80}?)(?:\s+por\s+valor|\s*[.,]|\s*$)/i) || [])[1]
    )

    const mMonto = t.match(/por\s+valor\s+de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
      || t.match(/monto\s+de\s*((?:RD|US)?\$?\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
      || t.match(/((?:RD|US)?\$\s*[\d.,]{1,20})\s*(DOP|USD)?/i)
    if (!mMonto) return null

    return {
      monto:    mMonto[1],
      moneda:   h.detectMoneda(`${mMonto[1]} ${mMonto[2] || ''}`),
      concepto: dest ? `Pago al Instante a ${dest}` : null,
      tarjeta_cuenta: last4 || null,
      destino:  dest,
    }
  },
})
