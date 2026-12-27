'use strict'

const { resolveBank } = require('../../../banks')

function firstDefined(...values) {
  return values.find(value => value !== undefined && value !== null && value !== '') ?? null
}

function maskedNumber(value) {
  if (!value) return null
  const text = String(value).trim()
  const digits = text.replace(/\D/g, '')
  if (digits.length < 4) return text
  return `****${digits.slice(-4)}`
}

function accountType(template = {}) {
  return /credit|tarjeta/i.test(`${template.id || ''} ${template.name || ''}`)
    ? 'credit-card'
    : 'bank-account'
}

function isoDate(value) {
  if (!value) return null
  const text = String(value)
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const match = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(text)
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null
}

/** Translate the legacy pipeline payload into bank-statement.v1 data. */
function normalize({ template = {}, rows = [], meta = {} } = {}) {
  const firstRow = rows[0] || {}
  const issuerId = firstDefined(meta.bankId, meta.banco, template.banco, firstRow.banco, firstRow.banco_id)
  const issuer = issuerId ? resolveBank(issuerId) : null
  const account = firstDefined(meta.cuenta, meta.cardLast4, firstRow.tarjeta_cuenta)
  const currencies = [...new Set(rows.map(row => row.moneda).filter(Boolean))]

  return {
    issuer: issuerId ? { id: issuerId, name: issuer?.displayName || issuerId } : null,
    account: { maskedNumber: maskedNumber(account), type: firstDefined(meta.cardType, accountType(template)) },
    statementDate: isoDate(firstDefined(meta.fechaCorte, meta.statementDate)),
    period: firstDefined(meta.period, null),
    currency: firstDefined(meta.moneda, template.moneda, currencies.length === 1 ? currencies[0] : null),
    billing: meta.billing || null,
    closingDate: isoDate(firstDefined(meta.closingDate, meta.fechaCorte, meta.statementDate)),
    dueDate: isoDate(meta.dueDate),
    cardNumberMasked: meta.cardNumberMasked || maskedNumber(account),
    totals: meta.totals || [],
    warnings: meta.warnings || [],
    transactions: rows.map(row => ({ ...row,
      date: isoDate(row.fecha), postedDate: isoDate(row.fecha_posteo || row.fecha),
      description: row.concepto, amount: row.monto, currency: row.moneda,
    })),
  }
}

module.exports = { normalize, maskedNumber, isoDate }
