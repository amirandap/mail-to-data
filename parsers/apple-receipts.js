'use strict'
/**
 * Apple Receipt Parser
 *
 * Parses Apple receipt PDFs (email-saved) to extract:
 *   - date, order ID, document number
 *   - line items: app/service name, description, price, type (subscription/purchase)
 *   - total (USD)
 *
 * Two receipt formats exist:
 *   1. Subscription renewal — simpler, item right after header
 *   2. Purchase receipt — has App Store/Apple TV sections, TOTAL line
 */

const path = require('path')
const config = require('../config')
const { pdfToText } = require('./utils/pdf-utils')
const { parseMonto, monthNumber } = require('./utils/common')

/**
 * Name of the account holder, as printed on the receipts, used only to filter
 * device labels ("<Name>'s iPhone") and footer noise out of item descriptions.
 *
 * This was a hardcoded first name in a service the README declares
 * tenant-agnostic: it silently did nothing for every deployment except one, and
 * leaked whose statements the code was written against. Read per call so a
 * value set after require() still applies.
 */
function holderName() {
  return (config.PDF_STATEMENT_HOLDER_NAME || '').trim()
}

/** Escape a string for safe interpolation into a RegExp. */
function reEscape(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Lines that are receipt chrome rather than item description: the
 * "Report a Problem" link, and the device the purchase was made on, which Apple
 * prints as "<holder>'s iPhone". The holder half is only added when
 * PDF_STATEMENT_HOLDER_NAME is configured — with no name set the device-label
 * pattern simply doesn't apply, which is the correct behavior for a deployment
 * that never told us whose receipts these are.
 */
function buildSkipRe() {
  const name = holderName()
  const device = name
    ? `|${reEscape(name)}[\u2018\u2019'\u0027]?s?\\s+(iPhone|iPad|Apple Watch|Mac)`
    : ''
  return new RegExp(`^(Report a Problem${device}|Save \\d+%)$`, 'i')
}

/** Header/footer noise inside a subscription receipt's description block. */
function isNoiseLine(line) {
  if (/^Report a Problem/i.test(line)) return true
  const name = holderName()
  return Boolean(name) && new RegExp(`^${reEscape(name)}`, 'i').test(line)
}

/**
 * DOP/USD exchange-rate band used to match a USD receipt to the DOP card charge
 * it produced. Configurable because a rate band hardcoded in source goes stale
 * silently — at which point receipts simply stop matching, with no error.
 */
const FX_MIN    = Number(process.env.APPLE_FX_DOP_PER_USD_MIN)    || 55
const FX_MAX    = Number(process.env.APPLE_FX_DOP_PER_USD_MAX)    || 85
const FX_TARGET = Number(process.env.APPLE_FX_DOP_PER_USD_TARGET) || 64

/**
 * Parse a US date string like "March 12, 2026" → "2026-03-12"
 */
function parseUsDate(str) {
  if (!str) return null
  const m = str.trim().match(/^(\w+)\s+(\d{1,2}),?\s+(\d{4})$/)
  if (!m) return null
  const mon = monthNumber(m[1])
  if (!mon) return null
  return `${m[3]}-${mon}-${m[2].padStart(2, '0')}`
}

/**
 * Parse a US date string → dd/mm/yyyy (DB format)
 */
function parseUsDateToDmy(str) {
  const iso = parseUsDate(str)
  if (!iso) return null
  const [y, m, d] = iso.split('-')
  return `${d}/${m}/${y}`
}

/**
 * Detect if a PDF raw text is an Apple receipt
 */
function detect(raw) {
  return /receipt/i.test(raw) &&
    /apple/i.test(raw) &&
    /no_reply@email\.apple\.com/i.test(raw)
}

/**
 * Parse a single Apple receipt PDF.
 * Returns { date, dateIso, dateDmy, orderId, documentNo, items[], totalUsd }
 *
 * Each item: { name, description, price, type: 'subscription'|'purchase'|'rental' }
 */
function parse(raw) {
  const result = {
    date: null,       // original date string
    dateIso: null,    // YYYY-MM-DD
    dateDmy: null,    // dd/mm/yyyy
    orderId: null,
    documentNo: null,
    items: [],
    totalUsd: null,
  }

  // ── Subscription-style receipt ──
  // Identified by: "Order ID: XXX" line (with colon), no "APPLE ACCOUNT" header
  const isSubscription = /^Order ID:/m.test(raw) && !/APPLE ACCOUNT/m.test(raw)

  if (isSubscription) {
    return parseSubscriptionReceipt(raw, result)
  }
  return parsePurchaseReceipt(raw, result)
}

/**
 * Subscription receipt format:
 *   Receipt
 *   February 28, 2025
 *   Order ID: XXXXXXXXXX
 *   Document: 100000000001
 *   ...
 *   ChatGPT            $19.99
 *   ChatGPT Plus (Monthly)
 *   Renews March 28, 2025
 */
function parseSubscriptionReceipt(raw, result) {
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean)

  // Date — first line after "Receipt" that looks like a date
  const receiptIdx = lines.findIndex(l => /^Receipt$/i.test(l))
  if (receiptIdx >= 0) {
    for (let i = receiptIdx + 1; i < Math.min(receiptIdx + 3, lines.length); i++) {
      const d = parseUsDate(lines[i])
      if (d) { result.date = lines[i]; result.dateIso = d; result.dateDmy = parseUsDateToDmy(lines[i]); break }
    }
  }

  // Order ID
  const orderM = raw.match(/Order ID:\s*(\S+)/i)
  if (orderM) result.orderId = orderM[1]

  // Document
  const docM = raw.match(/Document:\s*(\S+)/i)
  if (docM) result.documentNo = docM[1]

  // Items — between Apple Account line and "Billing and Payment"
  const accIdx = lines.findIndex(l => /Apple Account:/i.test(l))
  const billIdx = lines.findIndex(l => /^Billing and Payment$/i.test(l))
  const startSearch = accIdx >= 0 ? accIdx + 1 : (receiptIdx >= 0 ? receiptIdx + 5 : 0)
  const endSearch = billIdx >= 0 ? billIdx : lines.length

  let i = startSearch
  while (i < endSearch) {
    const line = lines[i]
    // Price line: $XX.XX
    const priceMatch = line.match(/^\$[\d,.]+$/)

    if (priceMatch && i > startSearch) {
      // Previous line should be the item name
      const name = lines[i - 1]
      // parseMonto, not parseFloat + .replace(',', '') — String#replace with a
      // string pattern swaps only the FIRST match, so '$1,234,567.89' became 1234.
      const price = parseMonto(line)

      // Check for description/renewal info after price
      let description = ''
      let type = 'purchase'
      for (let j = i + 1; j < Math.min(i + 4, endSearch); j++) {
        if (/^Renews\s/i.test(lines[j])) {
          type = 'subscription'
          description = description ? `${description}; ${lines[j]}` : lines[j]
          break
        }
        if (/^(Billing|Subtotal|$)/.test(lines[j])) break
        if (lines[j] && !/^\$/.test(lines[j]) && !isNoiseLine(lines[j])) {
          description = description ? `${description}; ${lines[j]}` : lines[j]
        }
      }

      result.items.push({ name, description, price, type })
    }
    i++
  }

  // Total
  const subtotalM = raw.match(/Subtotal\s*\$?([\d,.]+)/i)
  if (subtotalM) result.totalUsd = parseMonto(subtotalM[1])

  return result
}

/**
 * Purchase receipt format (with TOTAL / APPLE ACCOUNT header):
 *
 * Items appear between section headers (App Store, Apple TV, etc.) and TOTAL.
 * Each item block has: ItemName, optional details, device name, "Report a Problem", $price
 * — BUT price may appear before or after the item lines depending on the receipt.
 *
 * Strategy: collect all lines in each section, split into item blocks using
 * "Report a Problem" as delimiter, then extract name + price from each block.
 */
function parsePurchaseReceipt(raw, result) {
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean)

  // Date — look for "Dec 15, 2024" style after DATE header, or full month name
  const dateHeaderIdx = lines.findIndex(l => /^DATE$/i.test(l))
  if (dateHeaderIdx >= 0) {
    for (let i = dateHeaderIdx + 1; i < Math.min(dateHeaderIdx + 3, lines.length); i++) {
      // Short date "Dec 15, 2024"
      const sm = lines[i].match(/^(\w{3})\s+(\d{1,2}),?\s+(\d{4})$/)
      if (sm) {
        const mon = monthNumber(sm[1])
        if (mon) {
          result.dateIso = `${sm[3]}-${mon}-${sm[2].padStart(2, '0')}`
          result.dateDmy = `${sm[2].padStart(2, '0')}/${mon}/${sm[3]}`
          result.date = lines[i]
          break
        }
      }
      // Full date "December 15, 2024"
      const d = parseUsDate(lines[i])
      if (d) { result.date = lines[i]; result.dateIso = d; result.dateDmy = parseUsDateToDmy(lines[i]); break }
    }
  }

  // Fallback: Date: header in email
  if (!result.dateIso) {
    const dateM = raw.match(/Date:\s*(\w+ \d{1,2}, \d{4})/i)
    if (dateM) {
      result.date = dateM[1]
      result.dateIso = parseUsDate(dateM[1])
      result.dateDmy = parseUsDateToDmy(dateM[1])
    }
  }

  // Order ID
  const orderIdx = lines.findIndex(l => /^ORDER ID$/i.test(l))
  if (orderIdx >= 0 && orderIdx + 1 < lines.length) {
    // The order ID might be on next line or line after DOCUMENT NO.
    // Format: ORDER ID \n DOCUMENT NO. \n XXXXXXXXXX \n 100000000002
    // or:     ORDER ID \n XXXXXXXXXX
    for (let i = orderIdx + 1; i < Math.min(orderIdx + 4, lines.length); i++) {
      if (/^DOCUMENT NO/i.test(lines[i])) continue
      if (/^[A-Z0-9]{8,}$/i.test(lines[i]) && !result.orderId) {
        result.orderId = lines[i]
      } else if (/^\d{9,}$/.test(lines[i]) && !result.documentNo) {
        result.documentNo = lines[i]
      }
      if (result.orderId && result.documentNo) break
    }
  }

  // Collect lines between first section header and TOTAL
  const SERVICE_RE = /^(App Store|Apple TV\+?|iCloud\+?|Apple Music|Apple One|Apple Arcade|Apple News\+?|Apple Fitness\+?)$/i
  const SKIP_RE = buildSkipRe()
  const PRICE_RE = /^\$([\d,.]+)$/
  const DESC_RE = /^(In-App Purchase|Movie Rental|Rental|iOS App|Game|Book|TV Season|TV Episode)$/i

  // Find TOTAL position
  let totalIdx = lines.findIndex(l => /^TOTAL$/i.test(l))
  if (totalIdx < 0) totalIdx = lines.length

  // Find all section boundaries and prices within [first section .. TOTAL]
  let firstSection = -1
  const sectionMap = [] // { idx, name } for each section header
  const pricePositions = [] // { idx, price }

  for (let i = 0; i < totalIdx; i++) {
    const line = lines[i]
    if (SERVICE_RE.test(line)) {
      if (firstSection < 0) firstSection = i
      sectionMap.push({ idx: i, name: line })
    }
    const pm = line.match(PRICE_RE)
    if (pm && i > firstSection && firstSection >= 0) {
      pricePositions.push({ idx: i, price: parseMonto(pm[1]) })
    }
  }

  // For each price, look backward then forward for the item name
  for (const pp of pricePositions) {
    let name = null
    let description = ''
    let type = 'purchase'
    let section = null

    // Determine which section this price belongs to
    for (let s = sectionMap.length - 1; s >= 0; s--) {
      if (sectionMap[s].idx < pp.idx) { section = sectionMap[s].name; break }
    }

    // Find the search boundaries (prev price or section header .. next price or TOTAL)
    let searchStart = firstSection
    for (let s = sectionMap.length - 1; s >= 0; s--) {
      if (sectionMap[s].idx < pp.idx) { searchStart = sectionMap[s].idx; break }
    }
    for (const other of pricePositions) {
      if (other.idx < pp.idx && other.idx > searchStart) searchStart = other.idx + 1
    }

    let searchEnd = totalIdx
    for (const other of pricePositions) {
      if (other.idx > pp.idx) { searchEnd = Math.min(searchEnd, other.idx); break }
    }

    // BACKWARD search from price
    for (let j = pp.idx - 1; j >= searchStart; j--) {
      const prev = lines[j]
      if (SERVICE_RE.test(prev)) break
      if (PRICE_RE.test(prev)) break
      if (SKIP_RE.test(prev)) continue
      if (DESC_RE.test(prev)) {
        if (/Movie Rental|Rental/i.test(prev)) type = 'rental'
        if (/In-App Purchase/i.test(prev)) type = 'in-app'
        continue
      }
      if (/^Renews\s/i.test(prev)) { type = 'subscription'; description = prev; continue }
      if (/^(Subtotal|Florida|Tax|CST|HST|GST|PST|VAT)/i.test(prev)) continue
      if (!name) {
        name = prev
      }
    }

    // FORWARD search if backward didn't find a name
    if (!name) {
      for (let j = pp.idx + 1; j < searchEnd; j++) {
        const next = lines[j]
        if (SERVICE_RE.test(next)) break
        if (PRICE_RE.test(next)) break
        if (SKIP_RE.test(next)) continue
        if (DESC_RE.test(next)) continue
        if (/^(Subtotal|TOTAL|Florida|Tax|CST|HST|GST|PST|VAT|Report a Problem)/i.test(next)) continue
        if (!name) {
          name = next
          break
        }
      }
    }

    if (!name) continue

    // Gather description from lines between name and price (in either direction)
    const nameIdx = lines.indexOf(name, searchStart)
    const lo = Math.min(nameIdx, pp.idx) + 1
    const hi = Math.max(nameIdx, pp.idx)
    for (let j = lo; j < hi; j++) {
      const mid = lines[j]
      if (SKIP_RE.test(mid) || PRICE_RE.test(mid) || SERVICE_RE.test(mid)) continue
      if (DESC_RE.test(mid)) {
        if (/Movie Rental|Rental/i.test(mid)) type = 'rental'
        if (/In-App Purchase/i.test(mid)) type = 'in-app'
        continue
      }
      if (/^Renews\s/i.test(mid)) { type = 'subscription'; description += (description ? '; ' : '') + mid; continue }
      if (mid && !/^(Subtotal|Florida|Tax)/i.test(mid)) {
        description += (description ? '; ' : '') + mid
      }
    }

    // Also check for renewal info after the price
    for (let j = pp.idx + 1; j < Math.min(pp.idx + 3, searchEnd); j++) {
      const next = lines[j]
      if (!next || PRICE_RE.test(next) || SERVICE_RE.test(next) || /^(TOTAL|Subtotal)$/i.test(next)) break
      if (/^Renews\s/i.test(next)) {
        type = 'subscription'
        if (!description.includes(next)) description += (description ? '; ' : '') + next
      }
    }

    result.items.push({ name, description, price: pp.price, type, section })
  }

  // Total
  const totalM = raw.match(/TOTAL\s*\$?([\d,.]+)/i)
  if (totalM) result.totalUsd = parseMonto(totalM[1])

  // Fallback: Subtotal
  if (result.totalUsd == null) {
    const subM = raw.match(/Subtotal\s*\$?([\d,.]+)/i)
    if (subM) result.totalUsd = parseMonto(subM[1])
  }

  return result
}

/**
 * Parse a single receipt PDF file.
 * @param {string} filePath  Path to the PDF
 * @returns {{ parsed: object|null, error: string|null }}
 */
function parseOne(filePath) {
  try {
    const { raw } = pdfToText(filePath)
    if (!raw || raw.trim().length < 20) return { parsed: null, error: 'empty/image PDF' }

    const fileName = path.basename(filePath)
    const isApple = detect(raw)
    if (!isApple) {
      const isGeneric = /anthropic/i.test(raw) || Boolean(findExtraMerchant(raw))
      if (isGeneric) {
        const p = parseGenericReceipt(raw, fileName)
        return { parsed: p, error: null }
      }
      return { parsed: null, error: 'not a recognized receipt' }
    }

    const parsed = parse(raw)
    parsed.fileName = fileName
    return { parsed, error: null }
  } catch (err) {
    return { parsed: null, error: err.message }
  }
}

/**
 * Detect whether a raw text is any supported receipt type.
 * Returns 'apple' | 'anthropic' | null
 */
function detectReceipt(raw) {
  if (!raw || raw.trim().length < 20) return null
  if (detect(raw)) return 'apple'
  if (/anthropic/i.test(raw) && /receipt/i.test(raw)) return 'anthropic'
  const merchant = findExtraMerchant(raw)
  if (merchant && /receipt/i.test(raw)) return merchant.toLowerCase()
  return null
}

/**
 * Build a canonical filename for a parsed receipt.
 * e.g. "apple_receipt_2025_03_28_chatgpt.pdf"
 */
function canonicalReceiptName(parsed) {
  const date = (parsed.dateIso || 'unknown').replace(/-/g, '_')
  const items = (parsed.items || [])
    .filter(it => !/^(Local CST|Florida CST)/i.test(it.name))
    .map(it => it.name.toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 30))
  const slug = items.slice(0, 3).join('_') || 'unknown'
  const orderId = parsed.orderId ? `_${parsed.orderId}` : ''
  return `apple_receipt_${date}_${slug}${orderId}.pdf`
}

/**
 * Match a single parsed receipt against Apple DB transactions.
 * @param {object} parsed  Parsed receipt (needs dateIso, totalUsd, items)
 * @param {Array}  appleTxs  Array of DB rows { id, fecha, fecha_us, concepto, monto }
 * @param {Set}    [usedIds]  Already-matched tx IDs to skip
 * @returns {{ tx, newConcepto, daysDiff, ratio }|null}
 */
function matchToTransaction(parsed, appleTxs, usedIds = new Set()) {
  if (!parsed.dateIso || !parsed.totalUsd || !parsed.items.length) return null

  function usToIso(us) {
    if (!us) return null
    const [m, d, y] = us.split('/')
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`
  }
  function daysDiff(a, b) {
    if (!a || !b) return Infinity
    return Math.abs(new Date(a) - new Date(b)) / 86400000
  }

  const candidates = []
  for (const tx of appleTxs) {
    if (usedIds.has(tx.id)) continue
    const txIso = usToIso(tx.fecha_us)
    const diff = daysDiff(parsed.dateIso, txIso)
    if (diff > 10) continue
    // Implied DOP-per-USD rate for this candidate. The band (and the target the
    // tie-break sorts toward) come from APPLE_FX_DOP_PER_USD_MIN/MAX/TARGET so a
    // rate move is a config change, not a code change.
    const ratio = Math.abs(tx.monto) / parsed.totalUsd
    if (ratio < FX_MIN || ratio > FX_MAX) continue
    candidates.push({ tx, diff, ratio })
  }
  if (!candidates.length) return null

  candidates.sort((a, b) => a.diff !== b.diff
    ? a.diff - b.diff
    : Math.abs(a.ratio - FX_TARGET) - Math.abs(b.ratio - FX_TARGET))
  const best = candidates[0]

  const itemNames = parsed.items
    .filter(it => !/^(Local CST|Florida CST)/i.test(it.name))
    .map(it => it.name).join(', ')
  const newConcepto = `Apple: ${itemNames}`

  return { tx: best.tx, newConcepto, daysDiff: best.diff, ratio: best.ratio }
}

// `parseAll(dir)` used to live here: it walked a DIRECTORY with fs.readdirSync
// and console.error'd per-file failures. This is a stateless HTTP service that
// receives ONE file per request and has no directory to walk, so nothing could
// call it. Removed along with the `fs` import it was the only user of.

/**
 * Extra merchants whose receipts share the "Paid <date> / Amount paid" layout,
 * from RECEIPT_MERCHANTS (comma separated). Returns the configured name or null.
 */
function findExtraMerchant(raw) {
  const text = raw.toLowerCase()
  const names = (process.env.RECEIPT_MERCHANTS || '').split(',').map(n => n.trim()).filter(Boolean)
  return names.find(n => text.includes(n.toLowerCase())) || null
}

/**
 * Parse a non-Apple receipt (Anthropic, etc.)
 */
function parseGenericReceipt(raw, fileName) {
  const result = {
    date: null, dateIso: null, dateDmy: null,
    orderId: null, documentNo: null,
    items: [], totalUsd: null, fileName,
  }

  // Anthropic receipt
  if (/anthropic/i.test(raw)) {
    const dateM = raw.match(/Paid\s+(\w+ \d{1,2}, \d{4})/i)
    if (dateM) {
      result.date = dateM[1]
      result.dateIso = parseUsDate(dateM[1])
      result.dateDmy = parseUsDateToDmy(dateM[1])
    }
    const receiptM = raw.match(/Receipt number\s*\n?\s*([\w-]+)/i)
    if (receiptM) result.documentNo = receiptM[1]

    const descM = raw.match(/Receipt #[\w-]+\s*\n?\s*(.+)/i)
    const totalM = raw.match(/Amount paid\s*\n?\s*\$?([\d,.]+)/i)
    if (totalM) result.totalUsd = parseMonto(totalM[1])

    result.items.push({
      name: 'Anthropic Claude',
      description: descM?.[1]?.trim() || 'Anthropic subscription',
      price: result.totalUsd,
      type: 'subscription',
    })
    return result
  }

  const merchant = findExtraMerchant(raw)
  if (merchant) {
    const dateM = raw.match(/Paid\s+(\w+ \d{1,2}, \d{4})/i)
    if (dateM) {
      result.date = dateM[1]
      result.dateIso = parseUsDate(dateM[1])
      result.dateDmy = parseUsDateToDmy(dateM[1])
    }
    const totalM = raw.match(/Amount paid\s*\n?\s*\$?([\d,.]+)/i)
    if (totalM) result.totalUsd = parseMonto(totalM[1])

    result.items.push({
      name: merchant,
      description: `${merchant} receipt`,
      price: result.totalUsd,
      type: 'purchase',
    })
    return result
  }

  return result
}

/**
 * Build a readable concepto from receipt items.
 * e.g. "Apple: ChatGPT Plus, iCloud+ 2TB" or "Apple: Bumble Premium"
 */
function buildConcepto(parsed) {
  if (!parsed.items.length) return null
  const names = parsed.items.map(it => {
    // Use description for subscriptions (more specific)
    if (it.description && /monthly|yearly|annual|weekly/i.test(it.description)) {
      const sub = it.description.split(';')[0].trim()
      return `${it.name} (${sub})`
    }
    return it.name
  })
  if (names.length === 1) return `Apple: ${names[0]}`
  return `Apple: ${names.join(', ')}`
}

module.exports = {
  detect,
  detectReceipt,
  parse,
  parseOne,
  buildConcepto,
  canonicalReceiptName,
  matchToTransaction,
  parseUsDate,
  parseUsDateToDmy,
}
