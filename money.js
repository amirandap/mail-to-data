'use strict'
/**
 * money.js — la ÚNICA implementación de parseo y redondeo de dinero del repo.
 *
 * Antes de este módulo existían siete `parseMonto` con semánticas distintas
 * (parsers/utils/common.js, parsers/bills/utils.js, parsers/banks/banreservas-xls.js,
 * parsers/banreservas-recibo.js, parsers/scotiabank-pago-instante.js,
 * parsers/dgii-verify.js, email-parsers/templates/_helpers.js). Divergían en
 * casos reales y producían montos silenciosamente incorrectos:
 *
 *   "1.234,56"  → 1.23456 en unas, 1234.56 en otras   (×1000)
 *   "45,250"    → 45.250  en _helpers.js               (×1000)
 *   "1,180.00"  → 1       en ecf-xml.js                (×1000)
 *   "(1,234.56)" → null en todas (paréntesis contable = negativo)
 *   "1,234.56 CR" → se perdía el marcador de crédito
 *
 * Todo consumidor —parsers de archivo y parsers de correo por igual— debe
 * importar `parseMonto` de aquí. No reintroducir variantes locales.
 */

/**
 * Convierte un monto escrito en cualquiera de las convenciones que aparecen en
 * documentos financieros dominicanos a un Number, o `null` si no es un monto.
 *
 * Reglas, en orden:
 *   1. Un Number entra tal cual (los XLSX entregan celdas numéricas, y `0` es
 *      un monto legítimo — las implementaciones viejas lo descartaban por falsy).
 *   2. Paréntesis contables `(1,234.56)` → negativo.
 *   3. Sufijos `CR` / `DB` / `+` / `-` → signo.
 *   4. Prefijos de moneda `RD$`, `US$`, `DOP`, `USD`, `$`.
 *   5. Separadores: se decide por el TAMAÑO del último grupo, no por la posición
 *      del último separador. Un separador seguido de exactamente tres dígitos y
 *      sin ningún otro separador es separador de MILES (`45,250` → 45250).
 *      Esto es lo que arregla el bug de la nómina.
 *   6. Cualquier residuo no numérico invalida el monto (las viejas aceptaban
 *      `"12.34xyz"` → 12.34).
 *
 * @param {string|number|null|undefined} input
 * @returns {number|null}
 */
function parseMonto(input) {
  if (input === null || input === undefined || input === '') return null
  if (typeof input === 'number') return Number.isFinite(input) ? input : null

  let s = String(input).trim()
  if (!s) return null

  let negative = false

  // (1,234.56) → negativo
  if (/^\(.*\)$/.test(s)) {
    negative = true
    s = s.slice(1, -1).trim()
  }

  // Sufijo contable CR / DB, o signo al final
  const suffix = s.match(/(CR|DB|\+|-)\s*$/i)
  if (suffix) {
    if (/^(DB|-)$/i.test(suffix[1])) negative = true
    s = s.slice(0, suffix.index).trim()
  }

  // Prefijo de moneda
  s = s.replace(/^(RD|US|DOP|USD)?\s*\$\s*/i, '')
       .replace(/^(RD|US|DOP|USD)\s*/i, '')
       .trim()

  // Signo al principio
  if (/^-/.test(s)) { negative = !negative; s = s.slice(1).trim() }
  else if (/^\+/.test(s)) { s = s.slice(1).trim() }

  if (!s) return null

  const separators = s.match(/[.,]/g) || []

  if (separators.length === 0) {
    // Sin separadores: entero puro
  } else if (separators.length === 1) {
    // UN separador: decide el tamaño del grupo que le sigue.
    // Exactamente 3 dígitos → separador de miles ("45,250" y "45.250" → 45250).
    // Cualquier otra longitud → decimal ("94,06" → 94.06; "1,2345" → 1.2345).
    const m = s.match(/^(\d+)[.,](\d+)$/)
    if (!m) return null
    s = m[2].length === 3 ? m[1] + m[2] : m[1] + '.' + m[2]
  } else {
    // VARIOS separadores: el último es el decimal, los demás son de miles.
    const lastComma = s.lastIndexOf(',')
    const lastDot   = s.lastIndexOf('.')
    if (lastComma > lastDot) {
      // Convención europea: 1.234,56
      s = s.replace(/\./g, '').replace(',', '.')
    } else {
      // Convención estadounidense: 1,234.56
      s = s.replace(/,/g, '')
    }
  }

  if (!/^\d+(\.\d+)?$/.test(s)) return null

  const n = Number(s)
  if (!Number.isFinite(n)) return null
  return negative ? -n : n
}

/**
 * Redondea a 2 decimales SIN el error de punto flotante de `Math.round(n*100)/100`,
 * que devuelve 1 para round2(1.005) porque 1.005*100 === 100.49999999999999.
 */
function round2(n) {
  if (!Number.isFinite(n)) return n
  return Math.sign(n) * Math.round(Math.abs(n) * 100 + Number.EPSILON * Math.abs(n) * 100) / 100
}

/** Monto decimal → centavos enteros. La representación exacta para aritmética. */
function toCents(n) {
  if (!Number.isFinite(n)) return null
  return Math.round(n * 100 + (n < 0 ? -Number.EPSILON : Number.EPSILON) * Math.abs(n) * 100)
}

/** Centavos enteros → monto decimal. */
function fromCents(c) {
  if (!Number.isInteger(c)) return null
  return c / 100
}

/**
 * Suma una lista de montos decimales sin acumular error de punto flotante.
 * Usar esto en vez de `rows.reduce((s, r) => s + r.monto, 0)` en las
 * verificaciones aritméticas de los estados de cuenta.
 */
function sumMontos(values) {
  let cents = 0
  for (const v of values) {
    if (!Number.isFinite(v)) continue
    cents += toCents(v)
  }
  return fromCents(cents)
}

module.exports = { parseMonto, round2, toCents, fromCents, sumMontos }
