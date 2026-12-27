'use strict'
/**
 * email-parsers/bank-domains.js
 *
 * Compuerta de remitente del pipeline de correo. Un mensaje cuyo From no
 * resuelva a un banco conocido se rechaza sin probar ningún template.
 *
 * ── El fallo que corrige este archivo ────────────────────────────────────────
 * La versión anterior mantenía su propia lista de dominios y hacía:
 *
 *     BANK_DOMAINS.some(d => fromAddr.toLowerCase().includes(d))
 *
 * sobre la cabecera From COMPLETA, display name incluido. El display name es
 * texto libre que elige el remitente, así que:
 *
 *     '"scotiabank.com" <attacker@gmail.com>'   → true
 *     'noreply@notbanreservas.com.mx'           → true
 *     'attacker@scotiabank.com.evil.ru'         → true
 *
 * y cualquiera podía inyectar un ingreso de RD$500,000 en la contabilidad
 * mandando un correo desde una cuenta gratuita. Es el vector clásico de fraude
 * por "pago falso".
 *
 * Ahora la decisión la toma `banks.js`, que extrae el dominio REAL (lo que va
 * tras la última '@' de la dirección, ignorando el display name) y lo compara
 * por sufijo ANCLADO. `alertas@caribe.scotiabank.com` sigue pasando; los tres
 * casos de arriba, no.
 *
 * La lista local desapareció: era una segunda fuente de verdad que ya había
 * divergido (`caribe.scotiabank.com` y `tubanco.banreservas.com` eran entradas
 * redundantes que sólo existían porque el `includes` las cubría de todas formas,
 * y `bpd.com.do` estaba declarada sin que ningún template la reconociera).
 *
 * ADVERTENCIA: el From es falsificable. Esta compuerta impide la suplantación
 * por substring, pero NO sustituye a DKIM. Ver `runOnMessage` en `pipeline.js`.
 */

const { BANKS, bankFromEmail, fromDomain, bankId } = require('../banks')

/**
 * Dominios de correo de los bancos, DERIVADOS del registro canónico.
 * Se exporta sólo para diagnóstico / respuestas de la API: el matching real
 * nunca debe hacerse contra esta lista con `includes`.
 */
const BANK_DOMAINS = BANKS.flatMap(b => b.emailDomains)

/**
 * ¿El From resuelve a un banco conocido? (por dominio real, sufijo anclado)
 * @param {string} fromAddr — cabecera From completa, p. ej. '"Alertas" <alertas@scotiabank.com>'
 */
function isFromBank(fromAddr) {
  return bankFromEmail(fromAddr) !== null
}

/** Id canónico del banco remitente, o null. */
function bankIdFromEmail(fromAddr) {
  const bank = bankFromEmail(fromAddr)
  return bank ? bank.id : null
}

module.exports = {
  BANK_DOMAINS,
  isFromBank,
  bankIdFromEmail,
  bankFromEmail,
  fromDomain,
  bankId,
}
