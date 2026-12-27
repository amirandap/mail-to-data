'use strict'
/**
 * Banreservas — Notificación de Pago de Nómina.
 * Subject: "Notificaciones Banreservas"
 * From:    notificaciones@Banreservas.com
 *
 * Body pattern:
 *   Notificación de Pago de Nómina
 *   Su cuenta **2222, presenta un pago de nómina por DOP 45,250.00 el 23 Mar11:58
 *
 * ── Correcciones ────────────────────────────────────────────────────────────
 * 1. `detect` buscaba /n[oó]mina/i SUELTA en cualquier parte del cuerpo y tenía
 *    la prioridad más alta de todo el pipeline (25), así que ganaba a los demás
 *    templates de Banreservas. Un aviso de DÉBITO cuyo concepto mencionara la
 *    palabra ("presenta un débito por DOP 5,000.00 concepto pago de nómina")
 *    lo capturaba este template y salía como INGRESO de +5,000: para una
 *    empresa que PAGA nómina eso invierte el signo de su mayor egreso del mes.
 *    Ahora se exige la frase completa y la prioridad es la más baja.
 * 2. El monto salía de /por\s+.../ — la primera cifra tras CUALQUIER "por".
 *    Con un pie de página "disponible por 24 horas" el monto extraído era 24.
 *    Ahora la captura está anclada a la frase de nómina.
 * 3. El signo se deriva del cuerpo: `débito`/`cargo` → egreso.
 */

const h = require('./_helpers')

// Frase completa, no la palabra suelta. El monto se captura anclado a ella.
const NOMINA_RE = /presenta\s+un\s+(pago|d[eé]bito|cargo|cr[eé]dito)\s+(?:de\s+)?(?:n[oó]mina\s+)?por\s+(?:DOP|USD|RD\$|US\$|\$)?\s*([\d.,]{1,20})/i
const ES_NOMINA_RE = /presenta\s+un\s+(?:pago|d[eé]bito|cargo|cr[eé]dito)\s+(?:de\s+)?n[oó]mina\s+por/i

module.exports = h.defineTemplate({
  id:          'banreservas-nomina',
  banco:       'Banreservas',
  priority:    30,
  description: 'Banreservas — notificación pago de nómina',

  bank:    'banreservas',
  body:    [ES_NOMINA_RE],

  tipo:             'nomina',
  conceptoFallback: 'Pago de Nómina Banreservas',

  extract(t) {
    const m = t.match(NOMINA_RE)
    if (!m) return null

    // El signo lo decide el verbo que usa el propio banco, no una suposicion:
    // 'presenta un pago/credito de nomina' es un ingreso; 'presenta un debito/
    // cargo de nomina' es el egreso de la empresa que PAGA la nomina.
    const esDebito = /debito|cargo/.test(h.normalizeText(m[1]))

    const last4  = (t.match(/cuenta\s+[*_]{1,12}\s*(\d{4})\b/i) || [])[1] || h.extractLast4(t)
    const moneda = h.detectMoneda((t.match(/n[oó]mina\s+por\s+([A-Z$]{1,4})/i) || [])[1])

    return {
      monto:          m[2],
      moneda,
      tarjeta_cuenta: last4 || null,
      // Un pago de nómina RECIBIDO es crédito; uno EMITIDO por la empresa es débito.
      flujo:      esDebito ? 'debito' : 'credito',
      concepto:       esDebito ? 'Pago de Nómina Banreservas (débito)' : 'Pago de Nómina Banreservas',
    }
  },
})
