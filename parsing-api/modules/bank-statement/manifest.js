'use strict'

/**
 * Static, versioned description of the bank-statement module.
 *
 * Runtime activation and priority belong to the registry database.  This file
 * deliberately contains only code-owned capabilities, so a database row can
 * never make an arbitrary parser executable.
 */
const MODULE_ID = 'bank-statement'
const MODULE_VERSION = '1.0.0'

const PARSERS = Object.freeze([
  { id: 'bank-statement.bsc-credit-pdf-v1', templateIds: ['bsc-credit-pdf'], strategies: ['native-text'], priority: 110 },
  { id: 'bank-statement.popular-csv-v1', templateIds: ['popular-ahorro', 'popular-movimientos'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.banreservas-xls-v1', templateIds: ['banreservas-ahorro'], strategies: ['structured'], priority: 100 },
  { id: 'bank-statement.banreservas-movimientos-csv-v1', templateIds: ['banreservas-movimientos'], strategies: ['native-text'], priority: 95 },
  { id: 'bank-statement.popular-credit-pdf-v1', templateIds: ['popular-credit-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.scotiabank-credit-pdf-v1', templateIds: ['scotiabank-credit-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.scotiabank-savings-pdf-v1', templateIds: ['scotiabank-ahorro-pdf'], strategies: ['native-text'], priority: 100 },
  // Plantillas que el pipeline legacy ya resolvía pero que /v1/parse no exponía
  // (sin parser en el manifiesto y sin fila en el registro, la detección por
  // contenido las descartaba y todo terminaba en NO_PARSER_MATCHED).
  { id: 'bank-statement.scotiabank-business-pdf-v1', templateIds: ['scotiabank-empresarial-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.scotiabank-business-card-pdf-v1', templateIds: ['scotiabank-tc-empresarial-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.banreservas-card-pdf-v1', templateIds: ['banreservas-tc-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.blh-savings-pdf-v1', templateIds: ['blh-ahorro-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.promerica-account-pdf-v1', templateIds: ['promerica-cuenta-pdf'], strategies: ['native-text'], priority: 100 },
  { id: 'bank-statement.banesco-account-pdf-v1', templateIds: ['banesco-cuenta-pdf'], strategies: ['native-text'], priority: 100 },
])

const manifest = Object.freeze({
  id: MODULE_ID,
  version: MODULE_VERSION,
  displayName: 'Bank statement',
  acceptedExtensions: ['csv', 'xls', 'xlsx', 'pdf'],
  outputSchema: 'bank-statement.v1',
  strategies: ['native-text', 'structured'],
  parsers: PARSERS,
})

function findParser(parserId) {
  return PARSERS.find(parser => parser.id === parserId) || null
}

function parserForTemplate(templateId) {
  return PARSERS.find(parser => parser.templateIds.includes(templateId)) || null
}

module.exports = { manifest, MODULE_ID, MODULE_VERSION, PARSERS, findParser, parserForTemplate }
