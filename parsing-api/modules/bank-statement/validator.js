'use strict'

function warning(code, detail) { return { code, detail } }

/**
 * Validation is deliberately non-destructive: legacy parsers have years of
 * compatibility guarantees.  The module reports review requirements instead
 * of dropping rows that a caller may already rely on.
 */
function validate(data = {}, legacyRows = []) {
  const warnings = (data.warnings || []).map(detail => warning('STATEMENT_MISMATCH', detail))
  const transactions = Array.isArray(data.transactions) ? data.transactions : []
  const inheritedWarnings = Array.isArray(legacyRows.warnings) ? legacyRows.warnings : []
  warnings.push(...inheritedWarnings)

  if (!data.issuer?.id) warnings.push(warning('ISSUER_UNKNOWN', 'The statement issuer could not be determined.'))
  if (!transactions.length) warnings.push(warning('NO_TRANSACTIONS', 'No transactions were extracted from the statement.'))

  let invalidRows = 0
  for (const row of transactions) {
    if (!row || !row.fecha || !row.concepto || typeof row.monto !== 'number' || Number.isNaN(row.monto)) invalidRows++
    if (row?.signo_indeterminado) warnings.push(warning('SIGN_UNDETERMINED', `Transaction on ${row.fecha || 'unknown date'} needs sign review.`))
  }
  if (invalidRows) warnings.push(warning('INVALID_TRANSACTION_ROWS', `${invalidRows} transaction rows are missing required normalized fields.`))

  const needsReview = warnings.some(item => ['STATEMENT_MISMATCH', 'ISSUER_UNKNOWN', 'NO_TRANSACTIONS', 'SIGN_UNDETERMINED', 'INVALID_TRANSACTION_ROWS'].includes(item.code))
  return { valid: invalidRows === 0, needsReview, warnings }
}

module.exports = { validate }
