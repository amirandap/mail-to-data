'use strict'
/**
 * banks.js — el ÚNICO registro de identidad bancaria del repo.
 *
 * Antes de este módulo la existencia de un banco se declaraba en diez lugares
 * distintos (ENGINES de pipeline.js, templates/*.json, email-parsers/bank-domains.js,
 * los templates de correo, parsers/detect.js, bankSlug() de common.js, KNOWN_BANKS
 * de csv-utils.js, los literales dentro de cada parser, la tabla del README y
 * schemas.js), y ya habían divergido:
 *
 *   - El mismo banco emitía tres valores distintos en el campo `banco`:
 *     'popular' (JSON), 'Popular' (correo) y 'Banco Popular Dominicano' (PDF).
 *   - templates/banreservas-ahorro.json decía "banreservas" y
 *     templates/banreservas-movimientos.json decía "Banreservas".
 *   - bankSlug() y KNOWN_BANKS declaraban cinco bancos (BHD, Santa Cruz, Caribe,
 *     APAP, Citibank) que no tienen engine, template ni parser: falsos positivos
 *     de soporte que hacían que un CSV de BHD se parseara como Popular.
 *
 * Reglas:
 *   - `id` es el valor canónico que va en el campo `banco` de toda fila, venga
 *     de donde venga. Un consumidor que agrupe por `banco` debe obtener un grupo
 *     por banco, no tres.
 *   - `supported: false` marca un banco que el sistema reconoce por nombre pero
 *     NO sabe parsear. Sirve para dar un error honesto ("reconozco BHD pero no
 *     tengo parser") en vez de parsearlo mal en silencio.
 *   - `emailDomains` son dominios raíz. El matching es por sufijo real, nunca
 *     por substring: 'scotiabank.com.evil.ru' NO es Scotiabank.
 */

const BANKS = [
  {
    id: 'popular',
    displayName: 'Banco Popular Dominicano',
    supported: true,
    aliases: ['banco popular dominicano', 'banco popular', 'popular', 'bpd'],
    emailDomains: ['popularenlinea.com', 'bpd.com.do'],
  },
  {
    id: 'scotiabank',
    displayName: 'Scotiabank',
    supported: true,
    aliases: ['scotiabank', 'scotia', 'amex', 'american express'],
    emailDomains: ['scotiabank.com'],
  },
  {
    id: 'banreservas',
    displayName: 'Banreservas',
    supported: true,
    aliases: ['banreservas', 'banco de reservas', 'banco reservas', 'reservas'],
    emailDomains: ['banreservas.com'],
  },
  {
    id: 'blh',
    displayName: 'Banco López de Haro',
    supported: true,
    aliases: ['banco lopez de haro', 'banco lópez de haro', 'lopez de haro', 'lópez de haro', 'blh'],
    emailDomains: ['blh.com.do'],
  },
  {
    id: 'promerica',
    displayName: 'Banco Promerica',
    supported: true,
    aliases: ['banco promerica', 'promerica'],
    emailDomains: ['promerica.com.do'],
  },
  {
    id: 'banesco',
    displayName: 'Banesco',
    supported: true,
    aliases: ['banesco banco multiple', 'banesco banco múltiple', 'banesco'],
    emailDomains: ['banesco.com.do'],
  },
  // ── Reconocidos por nombre, SIN parser ────────────────────────────────────
  // No inventar soporte: estos existen aquí para poder rechazarlos con un
  // mensaje honesto en vez de dejar que un parser ajeno los procese mal.
  { id: 'bhd',       displayName: 'Banco BHD',        supported: false, aliases: ['banco bhd leon', 'banco bhd león', 'bhd leon', 'bhd león', 'bhd'], emailDomains: [] },
  { id: 'santacruz', displayName: 'Banco Santa Cruz', supported: true, aliases: ['banco santa cruz', 'santa cruz', 'santacruz'], emailDomains: [] },
  { id: 'caribe',    displayName: 'Banco Caribe',     supported: false, aliases: ['banco caribe', 'caribe'], emailDomains: [] },
  { id: 'apap',      displayName: 'APAP',             supported: false, aliases: ['apap', 'asociación popular de ahorros y préstamos'], emailDomains: [] },
  { id: 'citibank',  displayName: 'Citibank',         supported: false, aliases: ['citibank', 'citi'], emailDomains: [] },
]

const BY_ID = new Map(BANKS.map(b => [b.id, b]))

/** Todos los ids canónicos. Úsalo para construir enums, nunca los escribas a mano. */
const BANK_IDS = BANKS.map(b => b.id)

/** Ids de los bancos que el sistema realmente sabe parsear. */
const SUPPORTED_BANK_IDS = BANKS.filter(b => b.supported).map(b => b.id)

/** Quita acentos y normaliza a minúsculas, para comparar nombres de banco. */
function normalize(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Resuelve cualquier forma de escribir un banco al registro canónico.
 * Acepta un id, un displayName, un alias, o un texto que lo contenga
 * (p. ej. el bloque de cabecera de un CSV).
 * @returns {object|null} la entrada del registro, o null si no se reconoce.
 */
function resolveBank(input) {
  const n = normalize(input)
  if (!n) return null
  if (BY_ID.has(n)) return BY_ID.get(n)

  // Coincidencia exacta con un alias, antes que la coincidencia por contención,
  // para que "banco popular" no gane sobre "banco popular dominicano".
  for (const bank of BANKS) {
    if (bank.aliases.some(a => normalize(a) === n)) return bank
  }
  // Alias más largo primero: "banco bhd leon" gana sobre "bhd".
  const byLength = BANKS
    .flatMap(bank => bank.aliases.map(a => ({ bank, alias: normalize(a) })))
    .sort((x, y) => y.alias.length - x.alias.length)
  for (const { bank, alias } of byLength) {
    if (n.includes(alias)) return bank
  }
  return null
}

/**
 * Id canónico de un banco, o null si no se reconoce.
 * Reemplaza al viejo `bankSlug()` de parsers/utils/common.js, que estaba
 * exportado y no lo llamaba nadie mientras tres parsers hardcodeaban el literal.
 * A diferencia de aquel, devuelve null en vez de inventar un slug por accidente.
 */
function bankId(input) {
  const bank = resolveBank(input)
  return bank ? bank.id : null
}

/** Nombre legible de un banco, o null. */
function bankDisplayName(input) {
  const bank = resolveBank(input)
  return bank ? bank.displayName : null
}

/** ¿Este banco tiene parser? */
function isSupported(input) {
  const bank = resolveBank(input)
  return Boolean(bank && bank.supported)
}

/**
 * Extrae el dominio real de una cabecera From.
 * '"Alertas" <alertas@scotiabank.com>' → 'scotiabank.com'
 *
 * Es deliberadamente estricto: toma lo que está entre la ÚLTIMA '@' y el final
 * de la dirección, ignorando por completo el display name. El display name es
 * texto libre controlado por el remitente, y tratarlo como parte de la dirección
 * era lo que permitía que '"scotiabank.com" <attacker@gmail.com>' pasara el filtro.
 */
function fromDomain(fromHeader) {
  const s = String(fromHeader || '').trim()
  if (!s) return ''
  // Prefiere la dirección entre <>; si no hay, usa la cadena completa.
  const angle = s.match(/<([^<>]*)>\s*$/)
  const addr  = (angle ? angle[1] : s).trim()
  const at    = addr.lastIndexOf('@')
  if (at === -1) return ''
  return addr
    .slice(at + 1)
    .replace(/[>\s;,]+$/, '')
    .toLowerCase()
}

/**
 * Resuelve el banco a partir de la cabecera From, por sufijo de dominio ANCLADO.
 *
 * ADVERTENCIA DE SEGURIDAD: la cabecera From es texto libre y falsificable.
 * Esta función impide la suplantación por substring, pero NO sustituye a la
 * verificación DKIM. Todo llamador que convierta un correo en un asiento
 * contable debe además exigir DKIM verificado sobre el dominio que esto devuelve.
 * @returns {object|null}
 */
function bankFromEmail(fromHeader) {
  const domain = fromDomain(fromHeader)
  if (!domain) return null
  for (const bank of BANKS) {
    for (const d of bank.emailDomains) {
      if (domain === d || domain.endsWith('.' + d)) return bank
    }
  }
  return null
}

module.exports = {
  BANKS,
  BANK_IDS,
  SUPPORTED_BANK_IDS,
  resolveBank,
  bankId,
  bankDisplayName,
  isSupported,
  fromDomain,
  bankFromEmail,
}
