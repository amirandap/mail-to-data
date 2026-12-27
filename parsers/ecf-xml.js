'use strict'
/**
 * parsers/ecf-xml.js
 *
 * Parses a Dominican e-CF (Comprobante Fiscal Electrónico) XML — the DGII
 * standard electronic invoice format. Deterministic, no OCR/AI needed: any
 * vendor sending e-CF already gives you structured, digitally-signed RNC,
 * NCF, amounts, and line items directly in the XML.
 *
 * Schema reference (DGII e-CF v1.0):
 *   ECF > Encabezado > IdDoc > eNCF
 *   ECF > Encabezado > Emisor > RNCEmisor, RazonSocialEmisor, FechaEmision
 *   ECF > Encabezado > Totales > MontoGravadoTotal, TotalITBIS, MontoTotal
 *   ECF > DetallesItems > Item (repeated) > NombreItem, CantidadItem, PrecioUnitarioItem, MontoItem
 *
 * detect(xmlContent) → boolean
 * parse(xmlContent) → { rnc, ncf, proveedor_nombre, fecha_factura, moneda,
 *                       monto_subtotal, monto_itbis, monto_total, lineas, warnings }
 */

const { parseMonto, round2 } = require('../money')
const { warn }               = require('./utils/common')

/** Named XML entities that appear in vendor-generated e-CF payloads. */
const XML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
}

/**
 * Decode XML entities in a text node.
 *
 * Vendors escape ampersands and apostrophes in company names routinely
 * ("FERRETER&#205;A GONZ&#193;LEZ &amp; HIJOS"). Leaving them encoded put the
 * literal "&amp;" in `proveedor_nombre`, which then never matched the same
 * supplier written any other way.
 *
 * `&amp;` is decoded LAST so that "&amp;lt;" decodes to the literal "&lt;",
 * not to "<".
 */
function decodeEntities(s) {
  if (!s) return s
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&(lt|gt|quot|apos);/g, (_, name) => XML_ENTITIES[name])
    .replace(/&amp;/g, '&')
}

function safeCodePoint(cp) {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return ''
  try { return String.fromCodePoint(cp) } catch { return '' }
}

/**
 * Yield the RAW inner markup of each `<name>…</name>` element, in order.
 * Accepts attributes on the opening tag and an optional namespace prefix
 * (`<ns:MontoTotal>`).
 *
 * Linear on purpose: a lazy `<name>([\s\S]*?)</name>` regex rescans the rest of
 * the document for every unclosed opening tag. Here the first opening tag with
 * no closing tag ends the search, since no later one can have it either.
 */
function* elements(content, name) {
  const open = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^<>]*)?>`, 'g')
  const close = new RegExp(`</(?:[\\w.-]+:)?${name}>`, 'g')
  while (open.exec(content) !== null) {
    close.lastIndex = open.lastIndex
    const end = close.exec(content)
    if (!end) return
    yield content.slice(open.lastIndex, end.index)
    open.lastIndex = close.lastIndex
  }
}

/** Text content of the first `<name>` element, entities decoded. */
function tag(content, name) {
  const inner = tagBlock(content, name)
  return inner === null ? null : decodeEntities(inner).trim()
}

/**
 * Money value from an XML text node.
 *
 * Uses the shared `parseMonto`, NOT `parseFloat`. `parseFloat("1,180.00")`
 * stops at the comma and returns 1 — an RD$1,180 invoice was being stored as
 * RD$1, and the caller's `=== null` guard could not see it because 1 is not
 * null. Any value that is not a clean amount now comes back as null.
 */
function num(v) {
  return parseMonto(v)
}

/** DGII date format DD-MM-YYYY → YYYY-MM-DD */
function toIsoDate(ddmmyyyy) {
  if (!ddmmyyyy) return null
  const m = ddmmyyyy.match(/^(\d{2})-(\d{2})-(\d{4})$/)
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

/**
 * True when the payload looks like an e-CF.
 *
 * The root element must be matched WITH its attributes and any namespace
 * prefix: real DGII payloads are served as `<ECF xmlns="..." xmlns:xsi="...">`,
 * and requiring the literal `<ECF>` rejected every namespaced (i.e. every
 * schema-valid) document.
 */
const RE_ROOT  = /<(?:[\w.-]+:)?ECF(?:\s[^<>]*)?>/
const RE_ENCF  = /<(?:[\w.-]+:)?eNCF(?:\s[^<>]*)?>/
const RE_RNCEM = /<(?:[\w.-]+:)?RNCEmisor(?:\s[^<>]*)?>/

function detect(xmlContent) {
  const s = String(xmlContent || '')
  return RE_ROOT.test(s) && RE_ENCF.test(s) && RE_RNCEM.test(s)
}

function parse(xmlContent) {
  const encabezado = tagBlock(xmlContent, 'Encabezado') || xmlContent

  const rnc = tag(encabezado, 'RNCEmisor')
  const ncf = tag(encabezado, 'eNCF')
  const proveedor_nombre = tag(encabezado, 'RazonSocialEmisor') || tag(encabezado, 'NombreComercial')
  const fecha_factura = toIsoDate(tag(encabezado, 'FechaEmision'))

  const totales = tagBlock(encabezado, 'Totales') || ''
  const monto_subtotal = num(tag(totales, 'MontoGravadoTotal'))
  const monto_itbis = num(tag(totales, 'TotalITBIS'))
  const monto_total = num(tag(totales, 'MontoTotal'))

  const itemsBlock = tagBlock(xmlContent, 'DetallesItems') || ''
  const lineas = []
  for (const item of elements(itemsBlock, 'Item')) {
    lineas.push({
      descripcion: tag(item, 'NombreItem') || '',
      // `??`, not `||`: a legitimate quantity of 0 (a cancelled/zeroed line)
      // was being rewritten as 1, inventing a unit that was never ordered.
      cantidad: num(tag(item, 'CantidadItem')) ?? 1,
      precio_unitario: num(tag(item, 'PrecioUnitarioItem')) ?? num(tag(item, 'MontoItem')) ?? 0,
    })
  }

  if (!rnc || !ncf || monto_total === null) return null

  // ── Coherence check: subtotal + ITBIS must equal the declared total ─────────
  // The three amounts come from three different XML nodes; when they disagree,
  // at least one was misread (or the vendor's own document is inconsistent) and
  // the caller must not book it silently.
  const warnings = []
  if (monto_subtotal !== null && monto_itbis !== null) {
    const computed = round2(monto_subtotal + monto_itbis)
    const diff     = round2(Math.abs(computed - monto_total))
    if (diff >= 0.01) {
      warnings.push(warn(
        'VERIFICATION_MISMATCH',
        `subtotal(${monto_subtotal})+itbis(${monto_itbis})=${computed} != monto_total(${monto_total}), diff=${diff}`
      ))
    }
  }

  return {
    rnc,
    ncf,
    proveedor_nombre: proveedor_nombre || null,
    fecha_factura,
    fecha_vencimiento: null, // e-CF no trae fecha de vencimiento — es la del proveedor a su comprador, no un plazo de pago
    moneda: 'DOP', // e-CF de consumo interno siempre es DOP
    monto_subtotal,
    monto_itbis,
    monto_total,
    lineas,
    warnings,
  }
}

/**
 * Like `tag()` but returns the RAW inner markup (no entity decoding, no trim),
 * for container elements whose children still need to be matched.
 * Decoding a container would corrupt the `<` of its own child tags.
 */
function tagBlock(content, name) {
  if (!content) return null
  return elements(content, name).next().value ?? null
}

module.exports = { detect, parse }
