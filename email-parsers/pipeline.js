'use strict'
/**
 * email-parsers/pipeline.js
 *
 * Detect the right template for a single bank notification EMAIL (not a file
 * attachment — the subject/body text of the message itself) and run it.
 * This is the real-time counterpart to `../pipeline.js` (which parses
 * uploaded statement files): banks send an email per transaction as it
 * happens, well before the monthly statement is available, so a caller can
 * ingest transactions the same day instead of waiting for the cutoff.
 *
 * Cada template se declara con `_helpers.defineTemplate()` y expone:
 *   {
 *     id:       'popular-consumo',
 *     banco:    'Popular',
 *     banco_id: 'popular',
 *     priority: 65,            // ÚNICA entre todos los templates
 *     detect(msg) -> boolean,
 *     parse(msg, ctx) -> transaction|null      // ctx.warn(code, detail) es opcional
 *   }
 *
 * `msg` shape: { from, subject, text, html, date, dkim? }
 *   dkim: { result: 'pass'|'fail'|'none'|…, domain: 'scotiabank.com' }  (opcional)
 *
 * ── Contrato de salida ──────────────────────────────────────────────────────
 *   {
 *     template:    {id, banco, …} | null,
 *     transaction: object | null,
 *     notBank?:    true,          // el From no resuelve a ningún banco conocido
 *     rejected?:   true,          // se reconoció el banco pero NO se emite transacción
 *     reason?:     string,        // motivo legible de `rejected`/`notBank`
 *     error?:      string,        // el template lanzó
 *     warnings:    [{code, detail}],
 *     verification: {              // estado de verificación del remitente
 *       bank:        'scotiabank'|null,   // banco resuelto por dominio real
 *       from_domain: 'scotiabank.com',    // dominio REAL del From (sin display name)
 *       dkim:        'pass'|'fail'|'none'|'absent'|…,
 *       verified:    boolean,             // true SÓLO con DKIM pass del dominio del banco
 *     }
 *   }
 *
 * Códigos de warning que puede emitir:
 *   SENDER_UNVERIFIED       el mensaje no trae señal DKIM: el remitente NO está
 *                           verificado criptográficamente (el From es falsificable)
 *   MULTIPLE_TEMPLATES      más de un template reconoció el correo
 *   TEMPLATE_LOAD_ERROR     un template no pudo cargarse y quedó fuera del pipeline
 *   DETECT_ERROR            el detect() de un template lanzó
 *   DECLINED                el correo declara una transacción no efectuada
 *   ZERO_AMOUNT / CURRENCY_ASSUMED_DOP / DIRECTION_UNDETERMINED / DATE_MISSING /
 *   EXTRACT_ERROR           (emitidos por el esqueleto de template)
 */

const fs   = require('fs')
const path = require('path')

const { isFromBank, BANK_DOMAINS, bankFromEmail, fromDomain } = require('./bank-domains')
const TEMPLATES_DIR = path.join(__dirname, 'templates')

let TEMPLATES = []
/** Templates que NO pudieron cargarse: {file, error}. Se reportan como warning. */
let LOAD_ERRORS = []

function loadTemplates() {
  TEMPLATES = []
  LOAD_ERRORS = []
  for (const f of fs.readdirSync(TEMPLATES_DIR)) {
    if (!f.endsWith('.js') || f.startsWith('_')) continue
    const full = path.join(TEMPLATES_DIR, f)
    // Un template con un error de sintaxis tumbaba el `require` de este módulo,
    // que se ejecuta en el nivel superior → el servicio ENTERO no arrancaba.
    // Ahora el template roto se omite y el resto del pipeline sigue vivo.
    try {
      delete require.cache[require.resolve(full)]
      const t = require(full)
      if (!t || !t.id || typeof t.detect !== 'function' || typeof t.parse !== 'function') {
        console.warn('[email-parsers] Skipping invalid template:', f)
        LOAD_ERRORS.push({ file: f, error: 'no expone {id, detect(), parse()}' })
        continue
      }
      TEMPLATES.push(t)
    } catch (e) {
      console.error('[email-parsers] FAILED to load template', f, '-', e.message)
      LOAD_ERRORS.push({ file: f, error: e.message })
    }
  }

  // Prioridad descendente, y desempate DETERMINISTA por id. El sort de V8 es
  // estable, así que antes el desempate entre siete templates de prioridad 20
  // lo decidía el orden de readdirSync() — que el sistema de archivos no
  // garantiza. Dos despliegues del mismo código podían dar signos opuestos.
  TEMPLATES.sort((a, b) => (b.priority || 0) - (a.priority || 0) || String(a.id).localeCompare(String(b.id)))

  const dup = duplicatePriorities()
  if (dup.length) {
    console.warn('[email-parsers] Prioridades duplicadas (el orden depende del id):', dup.join(', '))
  }
  return TEMPLATES
}

/** Prioridades compartidas por más de un template — deben ser únicas. */
function duplicatePriorities() {
  const byPrio = new Map()
  for (const t of TEMPLATES) {
    const p = t.priority || 0
    byPrio.set(p, (byPrio.get(p) || []).concat(t.id))
  }
  return [...byPrio.entries()].filter(([, ids]) => ids.length > 1).map(([p, ids]) => `${p}: ${ids.join('+')}`)
}

function listTemplates() {
  if (!TEMPLATES.length) loadTemplates()
  return TEMPLATES.map(t => ({
    id: t.id,
    banco: t.banco || null,
    banco_id: t.banco_id || null,
    priority: t.priority || 0,
    description: t.description || '',
  }))
}

/**
 * TODOS los templates que reconocen el mensaje, en orden de prioridad.
 * Devolver el primero en silencio escondía los conflictos reales: un asunto
 * que satisface a la vez a `scotiabank-tc` y a `scotiabank-pago-instante`
 * produce transacciones de SIGNO OPUESTO según cuál gane.
 */
function detectTemplates(msg, warn) {
  if (!TEMPLATES.length) loadTemplates()
  const matches = []
  for (const t of TEMPLATES) {
    try {
      if (t.detect(msg)) matches.push(t)
    } catch (e) {
      console.error('[email-parsers] detect() error in', t.id, e.message)
      // Antes este catch era mudo: un template roto desaparecía del pipeline
      // sin que el llamador se enterara jamás.
      if (warn) warn('DETECT_ERROR', `${t.id}: ${e.message}`)
    }
  }
  return matches
}

/** Primer template que reconoce el mensaje (compatibilidad). */
function detectTemplate(msg) {
  return detectTemplates(msg, null)[0] || null
}

/**
 * Verificación del remitente.
 * El From es texto libre y falsificable: sin DKIM no hay ninguna garantía de
 * que el correo venga del banco. Si `msg.dkim` viene, se exige `pass` Y que el
 * dominio firmante pertenezca al mismo banco que el From.
 */
function checkDkim(dkim, bank) {
  if (dkim === undefined || dkim === null || dkim === '') {
    return {
      ok: true,
      warning: {
        code: 'SENDER_UNVERIFIED',
        detail: 'El mensaje no trae señal DKIM: el remitente no está verificado criptográficamente y la cabecera From es falsificable. Propagar DKIM para poder confiar en esta transacción.',
      },
    }
  }

  const raw    = typeof dkim === 'string' ? { result: dkim } : dkim
  const result = String((raw && raw.result) || '').toLowerCase().trim()
  if (result !== 'pass') {
    return { ok: false, reason: `DKIM no verificado (result="${result || 'ausente'}"): no se emite transacción desde un remitente sin firma válida.` }
  }

  const domain = String((raw && raw.domain) || '').toLowerCase().replace(/^@/, '').trim()
  if (!domain) {
    return { ok: false, reason: 'DKIM declara "pass" pero no indica el dominio firmante: no se puede confirmar que la firma sea del banco.' }
  }

  const signer = bankFromEmail(`dkim@${domain}`)
  if (!signer || signer.id !== bank.id) {
    return { ok: false, reason: `El dominio firmante DKIM ("${domain}") no corresponde al banco del remitente ("${bank.id}").` }
  }
  return { ok: true }
}

/**
 * Run the pipeline on a single message.
 * @param {{from:string, subject:string, text?:string, html?:string, date?:string, dkim?:object}} msg
 * @returns {{template:object|null, transaction:object|null, notBank?:boolean, rejected?:boolean, reason?:string, error?:string, warnings:Array, verification:object}}
 */
function runOnMessage(msg) {
  const warnings = []
  const warn = (code, detail) => {
    if (!warnings.some(w => w.code === code && w.detail === detail)) warnings.push({ code, detail })
  }

  for (const le of LOAD_ERRORS) {
    warn('TEMPLATE_LOAD_ERROR', `El template "${le.file}" no pudo cargarse y está fuera del pipeline: ${le.error}`)
  }

  const message = msg || {}
  const dkimRaw    = typeof message.dkim === 'string' ? { result: message.dkim } : (message.dkim || null)
  const dkimLabel  = dkimRaw && dkimRaw.result ? String(dkimRaw.result).toLowerCase().trim() : 'absent'
  const verification = {
    bank:        null,
    from_domain: fromDomain(message.from || '') || null,
    dkim:        dkimLabel,
    verified:    false,
  }

  // 1. El From debe resolver a un banco por DOMINIO REAL (banks.js), no por
  //    substring de la cabecera completa.
  const bank = bankFromEmail(message.from || '')
  if (!bank) {
    return {
      template: null, transaction: null, notBank: true,
      reason: 'El remitente no corresponde al dominio de ningún banco conocido.',
      warnings, verification,
    }
  }
  verification.bank = bank.id

  // 2. Verificación criptográfica del remitente.
  const dkim = checkDkim(message.dkim, bank)
  if (!dkim.ok) {
    return { template: null, transaction: null, rejected: true, reason: dkim.reason, warnings, verification }
  }
  verification.verified = !dkim.warning
  if (dkim.warning) warn(dkim.warning.code, dkim.warning.detail)

  // 3. Template(s).
  const matches = detectTemplates(message, warn)
  if (!matches.length) return { template: null, transaction: null, warnings, verification }
  if (matches.length > 1) {
    warn('MULTIPLE_TEMPLATES', `${matches.length} templates reconocieron este correo (${matches.map(t => t.id).join(', ')}); se usó "${matches[0].id}" por prioridad. Revisar las condiciones de detect().`)
  }
  const tmpl = matches[0]

  try {
    const tx = tmpl.parse(message, { warn })
    if (!tx) {
      return {
        template: tmpl, transaction: null, rejected: true,
        reason: `El template "${tmpl.id}" reconoció el correo pero no emitió transacción (declinada, dirección indeterminada o datos incompletos).`,
        warnings, verification,
      }
    }
    if (tx.kind !== 'transaction') {
      // Los avisos de "su estado de cuenta está listo" son trabajo del otro
      // pipeline (POST /pipeline), no de éste.
      return {
        template: tmpl, transaction: null, rejected: true,
        reason: `El template "${tmpl.id}" produjo un registro de tipo "${tx.kind}", que no es una transacción de este pipeline.`,
        warnings, verification,
      }
    }
    return { template: tmpl, transaction: tx, warnings, verification }
  } catch (e) {
    return { template: tmpl, transaction: null, error: e.message, warnings, verification }
  }
}

loadTemplates()

module.exports = {
  loadTemplates,
  listTemplates,
  detectTemplate,
  detectTemplates,
  runOnMessage,
  duplicatePriorities,
  BANK_DOMAINS,
  isFromBank,
  get loadErrors() { return LOAD_ERRORS.slice() },
}
