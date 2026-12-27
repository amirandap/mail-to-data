'use strict'
/**
 * Banco Popular — Notificación de Consumo (TC).
 * Subject: "Notificación de Consumo"
 * From:    notificaciones@popularenlinea.com
 *
 * Body pattern (plain-text after HTML strip):
 *   Gracias por utilizar su <PRODUCTO>, terminada en <NNNN>.
 *   ... Monto Moneda Fecha Comercio Estatus
 *   RD$<MONTO>  Peso dominicano  <DD/MM/YYYY>  <COMERCIO>  Aprobada
 *
 * Notas:
 *  - El asunto se compara sin acentos: el literal 'notificación de consumo'
 *    no coincidía con un asunto escrito "Notificacion de Consumo".
 *  - La guarda de transacción declinada ya no vive aquí: es única y obligatoria
 *    para los ocho templates (`_helpers.isDeclined`).
 *  - El concepto ya no puede salir de 9.000 caracteres: el truncado está en
 *    `buildTransaction`, no repetido (y olvidado) en cada template.
 */

const h = require('./_helpers')

module.exports = h.defineTemplate({
  id:          'popular-consumo',
  banco:       'Popular',
  priority:    65,
  description: 'Banco Popular — notificación de consumo con tarjeta',

  bank:    'popular',
  subject: ['notificacion de consumo'],

  tipo:             'gasto',
  flujo:        'debito',
  conceptoFallback: 'Consumo TC Popular',

  extract(t) {
    const last4 = (t.match(/terminada en\s*(\d{4})\b/i) || [])[1] || h.extractLast4(t)

    let monto, moneda = null, fecha = null, comercio = null

    // Fila completa: monto | moneda | fecha | comercio | estatus.
    // `(.+?)` acotado a una clase negada para que la fila no pueda degradarse.
    const m = t.match(/(RD\$|US\$|USD\$?|\$)\s*([\d.,]{1,20})\s+(?:peso\s+dominicano|d[oó]lar(?:es)?(?:\s+estadounidense)?|usd|dop)?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+([^|]{1,120}?)\s+(?:Aprobada|Aprobado)/i)
    if (m) {
      moneda   = h.detectMoneda(m[1])
      monto    = m[2]
      fecha    = m[3]
      comercio = m[4]
    } else {
      const m2 = t.match(/(RD\$|US\$|USD\$?|\$)\s*([\d.,]{1,20})/i)
      if (m2) { monto = m2[2]; moneda = h.detectMoneda(m2[1]) }
      const fm = t.match(/\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/)
      if (fm) fecha = fm[1]
    }

    if (monto == null) return null

    return {
      monto,
      moneda,
      fecha,
      concepto:       comercio,
      tarjeta_cuenta: last4 || null,
    }
  },
})
