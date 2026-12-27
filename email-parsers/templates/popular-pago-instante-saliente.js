'use strict'
/**
 * Banco Popular — Pago al Instante enviado (saliente).
 * Subject: "Notificaciones Pagos al Instante transferencia enviada"
 * From:    NOTIFICACIONES@POPULARENLINEA.COM
 *
 * Body pattern (after HTML→text):
 *   Estimado (a) SR JOHN DOE
 *   Le informamos que su transacción por pagos al instante fue enviada satisfactoriamente.
 *   Beneficiario: JOHN DOE
 *   Cuenta o Producto:******_0000
 *   Monto: RD$ 4,000.00
 *   Fecha: 1/4/2026
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'popular-pago-instante-saliente',
  banco:       'Popular',
  priority:    70,
  description: 'Banco Popular — Pago al Instante enviado (saliente)',

  bank:    'popular',
  subject: ['pagos al instante', 'enviada'],

  tipo:             'transferencia',
  flujo:        'debito',
  conceptoFallback: 'Pago al Instante Popular',

  extract(t) {
    const beneficiario = (t.match(/Beneficiario:\s*\|?\s*([^|]{1,120}?)(?:\s+Cuenta\s+o\s+Producto|\s*$)/i) || [])[1] || null

    // Cuenta origen — formato: ******_4444  o  *** 4444
    const last4 = (t.match(/Cuenta\s+o\s+Producto:?\s*\|?\s*[*_]{1,12}(\d{4})\b/i) || [])[1]
      || h.extractLast4(t)

    const montoStr = (t.match(/Monto:\s*\|?\s*(?:RD\$|US\$|DOP|USD|\$)?\s*([\d.,]{1,20})/i) || [])[1]
    const moneda   = h.detectMoneda((t.match(/Monto:\s*\|?\s*(RD\$|US\$|DOP|USD)/i) || [])[1])
    const fechaStr = (t.match(/Fecha:\s*\|?\s*([\d/.\-]{6,12})/i) || [])[1]

    const nombre = h.cleanField(beneficiario)

    return {
      monto:          montoStr,
      moneda,
      fecha:          fechaStr,
      concepto:       nombre ? `Pago al Instante a ${nombre}` : null,
      tarjeta_cuenta: last4 || null,
      destino:        nombre,
    }
  },
})
