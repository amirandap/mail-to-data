'use strict'
/**
 * Banreservas — Aviso de transferencia en el país (Internet Banking).
 * Subject: "Aviso de transferencia en el país"
 * From:    TuBanco@banreservas.com
 *
 * Body pattern:
 *   Cuenta Origen
 *     Titular: ...
 *     Número de cuenta: 0000000000
 *   Cuenta Destino
 *     Titular: COMERCIO EJEMPLO, S.R.L
 *     Número de cuenta: 0000000001
 *   Datos de la operación
 *     Concepto: Servicio de ejemplo
 *     Monto: DOP 1,500.00
 *     Impuesto: DOP 2.25
 *     Comisión: DOP 100.00
 *     Fecha de creación: 01/11/2025 14:05:23
 *     Resultado: Estado: Exitoso  Transacción: 1000001  Referencia: 41000000001
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'banreservas-aviso',
  banco:       'Banreservas',
  priority:    45,
  description: 'Banreservas — aviso de transferencia (IBanking)',

  bank:    'banreservas',
  subject: ['aviso de transferencia'],

  tipo:             'transferencia',
  flujo:        'debito',
  conceptoFallback: 'Transferencia Banreservas',

  extract(t) {
    const m = (re) => (t.match(re) || [])[1]

    // Clases negadas y cuantificadores acotados: nada de `(.+?)` seguido de
    // alternativas ambiguas sobre un cuerpo que el remitente controla.
    const concepto    = m(/Concepto:\s*\|?\s*([^|]{1,200}?)(?:\s+Monto:|\s*$)/i)
    const montoStr    = m(/Monto:\s*\|?\s*(?:DOP|USD|RD\$|US\$|\$)?\s*([\d.,]{1,20})/i)
    const moneda      = h.detectMoneda(m(/Monto:\s*\|?\s*([A-Z$]{1,4})/i))
    const fechaStr    = m(/Fecha de creaci[oó]n:\s*\|?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i)
    const cuentaOrig  = m(/Cuenta Origen[\s\S]{0,400}?N[uú]mero de cuenta:\s*\|?\s*(\d{1,20})/i)
    const titularDest = m(/Cuenta Destino[\s\S]{0,400}?Titular:\s*\|?\s*([^|]{1,120}?)(?:\s+N[uú]mero|\s*$)/i)
    const cuentaDest  = m(/Cuenta Destino[\s\S]{0,400}?N[uú]mero de cuenta:\s*\|?\s*(\d{1,20})/i)
    const referencia  = m(/Referencia:\s*\|?\s*(\d{1,30})/i) || m(/Transacci[oó]n:\s*\|?\s*(\d{1,30})/i)

    // El `Estado:` es OBLIGATORIO. Antes la guarda era `if (estado && ...)`,
    // así que un correo SIN el campo la esquivaba por completo. Y `\w` no cubre
    // acentos: "Anulación" se capturaba truncada como "Anulaci" y no encajaba
    // con ningún patrón de rechazo.
    const estado = m(/Estado:\s*\|?\s*([^|\s]{1,30})/i)
    if (!estado) return null
    if (!/exitos|aprobad|complet|procesad|realizad/i.test(h.normalizeText(estado))) return null

    return {
      monto:          montoStr,
      moneda,
      fecha:          fechaStr,
      concepto:       [titularDest, concepto].filter(Boolean).join(' — '),
      tarjeta_cuenta: cuentaOrig ? cuentaOrig.slice(-4) : null,
      destino:        titularDest || null,
      referencia:     referencia || null,
      cuenta_destino: cuentaDest || null,
    }
  },
})
