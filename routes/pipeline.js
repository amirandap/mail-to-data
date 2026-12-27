'use strict'
/**
 * parsing-api/routes/pipeline.js
 *
 * POST /pipeline
 *   Accepts a bank statement file, runs the unified pipeline, returns transactions.
 *   Optional parameters, accepted BOTH as query string (compatibility) and as
 *   multipart fields (where the rest of the operation's parameters already travel):
 *     templateId — force a specific template instead of auto-detecting
 *     dryRun     — skip this service's own audit persistence
 *
 * GET  /pipeline/templates      — list available templates (explicit projection)
 * GET  /pipeline/templates/:id  — a single template (same projection)
 * POST /pipeline/templates/reload — hot-reload templates from disk (x-admin-key)
 */

const { Router } = require('express')
const path       = require('path')
const db         = require('../db')
const { normalizeFileType } = require('../file-types')
const { runPipeline, loadTemplates, reloadTemplates } = require('../pipeline')
const { UPLOAD_LIMITS, makeUpload, autoCleanup, requireFile } = require('./_upload')
const { httpError, serverError, attachWarnings, parseBoolFlag, requireAdmin } = require('./_http')

const router = Router()

// memoria: runPipeline recibe el buffer y gestiona su propio temporal privado.
const upload = makeUpload({
  exts: ['pdf', 'csv', 'xls', 'xlsx'],
  maxBytes: UPLOAD_LIMITS.statement,
  memory: true,
})

// ── Clasificación de errores de runPipeline ──────────────────────────────────
/**
 * `runPipeline` lanza tres clases de error por el mismo canal:
 *   • del cliente      — "No template matched CSV file: x.csv"
 *   • de configuración — "Unknown engine: foo" (un template mal escrito)
 *   • de E/S           — no se pudo escribir el temporal, poppler no está, …
 *
 * Mapearlos todos a 422, como se hacía antes, le decía al cliente "tu archivo
 * está mal" cuando el problema era del servidor, y hacía que un template roto
 * nunca disparara una alerta. Sólo lo que un cliente puede corregir cambiando
 * el archivo o el templateId es 4xx; TODO lo demás sube como 500 y se registra.
 */
const CLIENT_ERROR_PATTERNS = [
  /^No template matched /i,
  /^Template not found: /i,
  /^Unsupported file extension/i,
  /could not detect variant/i,
  /^PDF protegido/i,
]

function isClientPipelineError(message) {
  return CLIENT_ERROR_PATTERNS.some(re => re.test(String(message || '')))
}

// ── POST / — run pipeline on uploaded file ────────────────────────────────────

router.post('/', upload.single('file'), autoCleanup, requireFile('file'), (req, res) => {
  // Los parámetros de la operación viajan en el cuerpo multipart junto al
  // archivo; el query string se sigue aceptando por compatibilidad con n8n.
  const rawTemplateId = req.body?.templateId ?? req.query.templateId
  const rawDryRun     = req.body?.dryRun     ?? req.query.dryRun

  if (rawTemplateId !== undefined && rawTemplateId !== null && typeof rawTemplateId !== 'string') {
    throw httpError(400, 'Parameter "templateId" must be a single string value.', { code: 'INVALID_PARAM' })
  }
  const templateId = rawTemplateId ? String(rawTemplateId) : null
  const dryRun     = parseBoolFlag('dryRun', rawDryRun, false)

  // Defensa en profundidad: `originalname` es texto del cliente y termina en la
  // columna source_file y en los nombres derivados. El arreglo de fondo está en
  // pipeline.js (writeTempFile ya no lo usa para construir rutas).
  const fileName = path.basename(req.file.originalname || 'upload')

  let result
  try {
    result = runPipeline({ buffer: req.file.buffer, fileName, templateId })
  } catch (err) {
    // Un motor que ya se clasificó a sí mismo manda sobre cualquier heurística:
    // lleva `status` y `code` explícitos (p. ej. XLS_NOT_BANRESERVAS, que
    // distingue "este XLSX no es de este banco" de un fallo del servidor).
    // Clasificar por el TEXTO del mensaje convertía esos 422 en un 500
    // genérico y perdía el código que el cliente necesita para ramificar.
    if (err.status >= 400 && err.status < 500) {
      throw httpError(err.status, err.message, { code: err.code || 'PIPELINE_REJECTED', cause: err })
    }
    if (isClientPipelineError(err.message)) {
      throw httpError(422, err.message, { code: 'PIPELINE_NO_MATCH', cause: err })
    }
    // Template mal configurado, motor inexistente, fallo de E/S: es nuestro.
    throw serverError(`runPipeline failed for ${fileName}: ${err.message}`, err)
  }

  const { template, rows = [], meta = {} } = result

  // Derive banco/cuenta from the actually parsed content (row data, then engine
  // meta), never from the static template — the template only says which
  // *format* matched, not which account/bank a given file belongs to. This is
  // what makes the same template reusable across every tenant/account.
  const banco  = rows[0]?.banco || meta.bankId || template.banco || null
  const cuenta = rows[0]?.tarjeta_cuenta || meta.cardLast4 || meta.accountNo || null
  const fechaCorte = meta.fechaCorte || null
  const billing    = meta.billing || null

  // ── Persistencia de auditoría ───────────────────────────────────────────────
  // El fallo de persistencia YA NO es silencioso. Antes, un `.xlsx` insertaba
  // 'xlsx' crudo en una columna con CHECK(file_type IN ('csv','pdf','xls')), el
  // INSERT lanzaba, un `console.warn` se lo tragaba, y la respuesta salía con
  // HTTP 200 y `statementId: null` — indistinguible de un dry-run exitoso.
  let statementId    = null
  let persisted      = false
  let deduped        = false
  let persistedError = null

  if (dryRun) {
    persistedError = 'dry run requested'
  } else {
    // normalizeFileType() devuelve null en vez de adivinar. Sin un valor válido
    // no se intenta el INSERT: se dice por qué, en vez de reventar en el CHECK.
    const fileType = normalizeFileType(fileName)
    if (!fileType) {
      persistedError = `file extension of "${fileName}" has no valid file_type mapping`
      console.error('[pipeline-route] Not persisting statement record:', persistedError)
    } else {
      try {
        // db.persistStatement() normaliza file_type, canonicaliza banco/bank_id,
        // deduplica por clave de negocio y hace todo en una transacción.
        const result = db.persistStatement({
          statement: {
            source_file: fileName,
            banco,
            cuenta,
            moneda:      rows[0]?.moneda || template.moneda || 'DOP',
            fecha_corte: fechaCorte,
            file_type:   fileType,
            bank_id:     meta.bankId   || null,
            card_type:   meta.cardType || null,
            card_last4:  meta.cardLast4 || null,
            // Sólo la cabecera, igual que antes: /pipeline devuelve las filas al
            // llamador y es él quien las aterriza donde correspondan. Cambiar
            // eso ahora duplicaría transacciones en la base de auditoría.
            tx_count:    rows.length,
          },
        })
        statementId = result.statementId
        deduped     = result.deduped
        persisted   = true
      } catch (e) {
        // El parseo fue correcto: se devuelve al cliente con 200, pero marcado
        // como NO persistido. El motivo interno va al log, no a la respuesta.
        persistedError = 'audit insert failed'
        console.error('[pipeline-route] Failed to persist statement record:', e)
      }
    }
  }

  const payload = {
    template: { id: template.id, name: template.name },
    // Normalized, content-derived identifiers — this is what a caller (n8n, a
    // script) should use to decide where a statement's transactions belong.
    banco,
    cuenta,
    fecha_corte: fechaCorte,
    billing,
    tx_count: rows.length,
    txCount:  rows.length,   // alias camelCase — no romper clientes vivos
    rows,
    meta,
    dry_run: dryRun,
    persisted,
    deduped,
    statement_id: statementId,
    statementId,             // alias camelCase — no romper clientes vivos
  }
  if (!persisted && persistedError) payload.persisted_reason = persistedError

  // Los parsers cuelgan `warnings` del array de filas (propiedad no enumerable),
  // y algunos motores lo devuelven en `meta`. Se miran los tres sitios.
  res.json(attachWarnings(payload, result, rows, meta))
})

// ── Proyección de templates ──────────────────────────────────────────────────
/**
 * Proyección EXPLÍCITA: `priority` se expone porque es justo el campo que
 * gobierna el orden de detección (quien depura "por qué matcheó el template
 * equivocado" lo necesita), mientras que `parser` queda fuera porque es
 * configuración interna del motor (nombre de engine, offsets de columna,
 * regex de detección) que no le sirve a ningún cliente y sí a un atacante.
 */
function projectTemplate(t) {
  return {
    id:             t.id,
    name:           t.name,
    banco:          t.banco,
    tarjeta_cuenta: t.tarjeta_cuenta,
    moneda:         t.moneda,
    file_types:     t.fileTypes,
    fileTypes:      t.fileTypes,   // alias camelCase — no romper clientes vivos
    priority:       t.priority ?? 0,
    engine:         t.parser?.engine ?? null,
  }
}

// ── GET /templates — list all templates ───────────────────────────────────────

router.get('/templates', (_req, res) => {
  const templates = loadTemplates().map(projectTemplate)
  res.json({ count: templates.length, templates })
})

// ── POST /templates/reload — hot-reload templates at runtime ─────────────────
// Cambia el comportamiento de TODAS las peticiones posteriores del proceso
// (recarga módulos desde disco), así que exige el header administrativo en vez
// de la misma autorización que un parseo normal.

router.post('/templates/reload', (req, res) => {
  requireAdmin(req, 'Reloading templates')
  const templates = reloadTemplates()
  res.json({ ok: true, count: templates.length, loaded: templates.map(t => t.id) })
})

// Registrado ANTES de GET /templates/:id a propósito: sin esto un
// `GET /pipeline/templates/reload` cae en el handler de `:id` y responde
// `404 Template not found: reload`, que es un diagnóstico engañoso.
router.get('/templates/reload', (_req, res) => {
  res.set('Allow', 'POST')
  res.status(405).json({ error: 'Use POST /pipeline/templates/reload (requires x-admin-key).', code: 'METHOD_NOT_ALLOWED' })
})

// ── GET /templates/:id — single template ─────────────────────────────────────

router.get('/templates/:id', (req, res) => {
  const tmpl = loadTemplates().find(t => t.id === req.params.id)
  if (!tmpl) {
    throw httpError(404, `Template not found: ${req.params.id}`, { code: 'TEMPLATE_NOT_FOUND' })
  }
  res.json(projectTemplate(tmpl))
})

module.exports = router
