'use strict'
/**
 * Banreservas — Recibo de la transacción (App Banreservas).
 * Subject: "Recibo de la transacción"
 * From:    NotificacionesTuBancoApp@banreservas.com
 *
 * Body pattern:
 *   Monto: DOP 2,000.00
 *   Transacción: Transferencia a Tercero
 *   Origen: <NOMBRE>, Cuenta de ahorro DOP ** - 2222
 *   Destino: <NOMBRE>, Cuenta de ahorro DOP ** - 3333
 *   Fecha de transacción: 26 de Abril 2026 - 06:56 PM
 *   Impuestos: DOP 3.00
 *   Número de transacción: 200000000001
 *
 * ── ReDoS corregido ─────────────────────────────────────────────────────────
 * Las capturas de Origen/Destino eran:
 *     `Origen:\s*\|?\s*(.+?)(?:\s*\|\s*)+(?:Destino:|$)`
 * un cuantificador ANIDADO con `\s*` ambiguo dentro. `htmlToText` convierte
 * cada `</td>` en " | ", así que cualquier tabla HTML lo alimentaba: 24 pipes
 * en 57 bytes tardaban 3.9 s, cuadruplicando cada 2 pipes. Node es monohilo:
 * un solo POST congelaba el servicio entero. Ahora es una clase negada `[^|]`,
 * que no puede retroceder.
 */

const h = require('./_helpers')

const SEP = '\\s*\\|?\\s*'

module.exports = h.defineTemplate({
  id:          'banreservas-recibo',
  banco:       'Banreservas',
  priority:    40,
  description: 'Banreservas — recibo de transacción App',

  bank:    'banreservas',
  subject: ['recibo de la transacci'],

  tipo:             'transferencia',
  flujo:        'debito',
  conceptoFallback: 'Transacción Banreservas',

  extract(t) {
    const m = (re) => (t.match(re) || [])[1]

    const montoStr  = m(new RegExp(`Monto:${SEP}(?:DOP|USD|RD\\$|US\\$|\\$)?\\s*([\\d.,]{1,20})`, 'i'))
    const moneda    = h.detectMoneda(m(new RegExp(`Monto:${SEP}([A-Z$]{1,4})`, 'i')))
    const tipoTx    = m(new RegExp(`Transacci[oó]n:${SEP}([^|]{1,120})`, 'i'))
    const origen    = m(/Origen:\s*\|?\s*([^|]{1,200})/i)
    const destino   = m(/Destino:\s*\|?\s*([^|]{1,200})/i)
    const fechaStr  = m(new RegExp(`Fecha de transacci[oó]n:${SEP}(\\d{1,2}\\s+de\\s+[a-zA-ZáéíóúÁÉÍÓÚ]{3,12}\\s+\\d{4})`, 'i'))
    const numTx     = m(new RegExp(`N[uú]mero de transacci[oó]n:${SEP}(\\d{1,30})`, 'i'))
    const last4orig = origen ? ((origen.match(/(?:[*_]+|-)\s*(\d{4})\s*$/) || [])[1] || null) : null

    return {
      monto:          montoStr,
      moneda,
      fecha:          fechaStr,
      concepto:       destino || tipoTx || null,
      tarjeta_cuenta: last4orig,
      origen:         origen || null,
      destino:        destino || null,
      referencia:     numTx || null,
    }
  },
})
