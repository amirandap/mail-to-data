'use strict'
/**
 * routes/email-transaction.js
 *
 * POST /email-transaction
 *   Accepts a single bank notification email (JSON, not a file) and returns
 *   the parsed transaction if recognized — real-time counterpart to
 *   POST /pipeline for per-transaction alert emails instead of statement
 *   files. Meant to be called once per incoming email (e.g. from an n8n
 *   Gmail Trigger), before the monthly statement is even available.
 *
 * Body: { from, subject, text?, html?, date?, dkim? }
 *   from    — string, requerido (cabecera From completa)
 *   subject — string, requerido
 *   text    — string, cuerpo en texto plano
 *   html    — string, cuerpo HTML.  Al menos uno de text/html es requerido.
 *   date    — string, opcional
 *   dkim    — { result, domain }, opcional — resultado de la verificación DKIM
 *             que hizo el receptor de correo. La cabecera From es texto libre y
 *             falsificable: sin DKIM verificado sobre el dominio del banco,
 *             "viene de Popular" es sólo lo que dice el remitente.
 *
 * GET /email-transaction/templates      — lista de plantillas de correo
 * GET /email-transaction/templates/:id  — una plantilla concreta
 *
 * ── Semántica de estado ──────────────────────────────────────────────────────
 * "No reconocido" es un RESULTADO VÁLIDO de clasificación → 200 con
 * `matched: false` y un `reason`/`code`. Sólo "reconocido pero roto" (la
 * plantilla dijo que era suyo y su parse() lanzó) es 422. Un cliente que
 * orqueste el fallback entre /email-transaction, /invoice-xml e /invoice-qr
 * necesita una sola rama, no dos.
 */

const { Router } = require('express')
const { runOnMessage, listTemplates } = require('../email-parsers/pipeline')
const { httpError } = require('./_http')

const router = Router()

// Longitudes máximas. Existen porque el cuerpo JSON de esta ruta admite 1 MB
// (config.UPLOAD_LIMITS.emailBody) y sin techos por campo un solo `subject` de
// un megabyte llega hasta los regex de las plantillas.
const FIELD_LIMITS = {
  from:    1000,     // RFC 5322 acota la línea a 998 octetos
  subject: 2000,
  text:    600_000,
  html:    900_000,
  date:    100,
}

const DKIM_RESULTS = new Set(['pass', 'fail', 'none', 'neutral', 'policy', 'temperror', 'permerror'])

/** 422 con el nombre del campo concreto. */
function invalidField(field, detail) {
  return httpError(422, `Invalid field "${field}": ${detail}`, { code: 'INVALID_FIELD' })
}

/**
 * Valida tipo, no-vacío y longitud.
 *
 * Antes esta ruta sólo comprobaba veracidad (`if (!from || !subject || ...)`),
 * así que `{"from": 12345}` — JSON perfectamente válido — pasaba la guarda y
 * reventaba más abajo con `TypeError: fromAddr.toLowerCase is not a function`,
 * o sea un 500 por un error del cliente.
 */
function requireStringField(body, field) {
  const v = body[field]
  if (v === undefined || v === null || v === '') {
    throw invalidField(field, 'required')
  }
  if (typeof v !== 'string') {
    throw invalidField(field, `expected a string, got ${Array.isArray(v) ? 'array' : typeof v}`)
  }
  if (v.length > FIELD_LIMITS[field]) {
    throw invalidField(field, `exceeds the ${FIELD_LIMITS[field]}-character limit`)
  }
  return v
}

function optionalStringField(body, field) {
  const v = body[field]
  if (v === undefined || v === null || v === '') return ''
  if (typeof v !== 'string') {
    throw invalidField(field, `expected a string, got ${Array.isArray(v) ? 'array' : typeof v}`)
  }
  if (v.length > FIELD_LIMITS[field]) {
    throw invalidField(field, `exceeds the ${FIELD_LIMITS[field]}-character limit`)
  }
  return v
}

/** `dkim: { result, domain }` — opcional, pero si viene tiene que estar bien. */
function parseDkim(raw) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidField('dkim', 'expected an object { result, domain }')
  }
  const result = raw.result
  const domain = raw.domain
  if (typeof result !== 'string' || !DKIM_RESULTS.has(result.toLowerCase())) {
    throw invalidField('dkim.result', `expected one of ${[...DKIM_RESULTS].join(', ')}`)
  }
  if (domain !== undefined && domain !== null && domain !== '' && typeof domain !== 'string') {
    throw invalidField('dkim.domain', 'expected a string')
  }
  if (typeof domain === 'string' && domain.length > 253) {
    throw invalidField('dkim.domain', 'exceeds the 253-character limit')
  }
  return { result: result.toLowerCase(), domain: domain ? String(domain).trim().toLowerCase() : null }
}

/** Respuesta de "no reconocido": 200, matched:false, con código estable. */
function notMatched(res, code, reason, template = null, extra = {}) {
  return res.json({
    matched:  false,
    code,
    reason,
    template: template ? { id: template.id, banco: template.banco } : null,
    transaction: null,
    ...extra,
  })
}

router.post('/', (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(422, 'Request body must be a JSON object.', { code: 'INVALID_BODY' })
  }

  const from    = requireStringField(body, 'from')
  const subject = requireStringField(body, 'subject')
  const text    = optionalStringField(body, 'text')
  const html    = optionalStringField(body, 'html')
  const date    = optionalStringField(body, 'date')
  if (!text && !html) {
    throw invalidField('text/html', 'at least one of "text" or "html" is required')
  }
  const dkim = parseDkim(body.dkim)

  const msg = { from, subject, text, html, date: date || null }
  if (dkim) msg.dkim = dkim

  const result = runOnMessage(msg)
  const { template, transaction, notBank, rejected, reason, error, warnings, verification } = result

  const extra = {}
  if (warnings?.length) extra.warnings = warnings
  if (verification)     extra.verification = verification

  // ── "No reconocido" / "no se emite transacción" → 200 con matched:false ────
  if (notBank) {
    return notMatched(res, 'SENDER_NOT_A_BANK', reason || 'sender not a recognized bank domain', null, extra)
  }

  if (error) {
    // Reconocido pero roto → 422. El mensaje de la excepción interna NO se
    // devuelve al cliente (podía llevar rutas y trazas): se registra aquí y
    // el cliente recibe un código estable con el id de la plantilla.
    console.error(`[email-transaction] template "${template?.id}" failed to parse:`, error)
    return res.status(422).json({
      matched:  false,
      code:     'TEMPLATE_PARSE_FAILED',
      reason:   `template "${template?.id}" recognized this email but failed to parse it`,
      template: template ? { id: template.id, banco: template.banco } : null,
      transaction: null,
      ...extra,
    })
  }

  if (rejected) {
    // Dos casos, ambos "no hay transacción" y por tanto 200:
    //   • sin template  → el remitente no pasó la verificación DKIM
    //   • con template  → la plantilla reconoció el correo y declinó
    //     (transacción rechazada, aviso de estado listo, datos incompletos)
    const code = template ? 'TEMPLATE_DECLINED' : 'SENDER_NOT_VERIFIED'
    return notMatched(res, code, reason || 'no transaction emitted', template, extra)
  }

  if (!template) {
    return notMatched(res, 'NO_TEMPLATE_MATCHED', reason || 'no template recognized this email', null, extra)
  }

  if (!transaction) {
    return notMatched(res, 'TEMPLATE_DECLINED', reason || 'template matched but declined', template, extra)
  }

  res.json({
    matched: true,
    template: { id: template.id, banco: template.banco },
    transaction,
    ...extra,
  })
})

// ── Templates ─────────────────────────────────────────────────────────────────

router.get('/templates', (_req, res) => {
  const templates = listTemplates()
  res.json({ count: templates.length, templates })
})

// Existía para /pipeline pero no aquí: un cliente que quisiera inspeccionar una
// plantilla de correo tenía que descargarse la lista entera y filtrar.
router.get('/templates/:id', (req, res) => {
  const tmpl = listTemplates().find(t => t.id === req.params.id)
  if (!tmpl) {
    throw httpError(404, `Template not found: ${req.params.id}`, { code: 'TEMPLATE_NOT_FOUND' })
  }
  res.json(tmpl)
})

module.exports = router
