'use strict'
/**
 * parsing-api/routes/bank-statements.js
 *
 * POST /bank-statements
 *   Accepts a bank statement file (CSV, XLS/XLSX, or PDF).
 *   Detects the bank and file format, parses transactions, persists to the
 *   parsing-api's own database, and returns the structured result.
 *
 * Optional form fields for PDFs (avoids a second pdftotext call when the
 * caller already extracted the text):
 *   layout_text — pdftotext -layout output
 *   raw_text    — pdftotext raw output
 *
 * ⚠️ Cuando el cliente manda AMBOS, el PDF subido NO se lee: la clasificación,
 * el parseo y la fila persistida se derivan de texto que envía el cliente,
 * mientras `source_file` sigue apuntando al archivo real. Eso desacopla la
 * auditoría del contenido auditado, así que ahora queda marcado explícitamente
 * con `text_source: 'client' | 'extracted'` en la respuesta y —cuando la
 * columna existe— en la fila persistida. Un consumidor que audite puede filtrar
 * por él; antes no había forma de distinguirlo.
 */

const { Router } = require('express')
const db         = require('../db')

const { normalizeFileType, extensionOf } = require('../file-types')

// Import parsers from the parent parsers/ directory
const {
  readFileContent,
  detectAndParseCsv,
  pdfToText,
  detectAndParsePdf,
  detectAndParseXls,
  classifyFile,
} = require('../parsers')

const { UPLOAD_LIMITS, makeUpload, autoCleanup, requireFile } = require('./_upload')
const { httpError, serverError, attachWarnings } = require('./_http')

const router = Router()

// `layout_text` / `raw_text` son el texto completo de un PDF de varias páginas:
// el fieldSize por defecto (64 KB) los truncaría. 6 campos × 2 MB acota el
// cuerpo total sin recortar un estado de cuenta legítimo.
const upload = makeUpload({
  exts: ['pdf', 'csv', 'xls', 'xlsx'],
  maxBytes: UPLOAD_LIMITS.statement,
  maxFields: 6,
  maxFieldBytes: 2 * 1024 * 1024,
})

/**
 * 4xx curado con cuerpo estructurado (`detected_type`), que el manejador
 * central de server.js no transporta. El mensaje es texto de esta ruta, nunca
 * `e.message` de un error interno.
 */
function fail(res, status, code, message, extra = {}) {
  return res.status(status).json({ error: message, code, ...extra })
}

// ── POST / ────────────────────────────────────────────────────────────────────

router.post('/', upload.single('file'), autoCleanup, requireFile('file'), (req, res) => {
  const tmpPath      = req.file.path
  const originalName = req.file.originalname || 'file'
  const ext          = extensionOf(originalName)

  // ── CSV ────────────────────────────────────────────────────────────────────
  if (ext === 'csv') {
    return res.json(parseCsv(tmpPath, originalName))
  }

  // ── XLS / XLSX ─────────────────────────────────────────────────────────────
  if (ext === 'xls' || ext === 'xlsx') {
    return res.json(parseXls(tmpPath, originalName))
  }

  // ── PDF ────────────────────────────────────────────────────────────────────
  if (ext === 'pdf') {
    // Accept pre-extracted text from caller (avoids double pdftotext call).
    // multer populates req.body with non-file form fields automatically.
    let layout = req.body?.layout_text || null
    let raw    = req.body?.raw_text    || null

    if (layout !== null && typeof layout !== 'string') {
      throw httpError(400, 'Field "layout_text" must be a string.', { code: 'INVALID_FIELD' })
    }
    if (raw !== null && typeof raw !== 'string') {
      throw httpError(400, 'Field "raw_text" must be a string.', { code: 'INVALID_FIELD' })
    }

    // Sólo se considera "texto del cliente" si el cliente aportó AMBOS: con uno
    // solo se vuelve a extraer del PDF y el origen real es el archivo.
    let textSource = 'client'
    if (!layout || !raw) {
      textSource = 'extracted'
      try {
        ;({ layout, raw } = pdfToText(tmpPath))
      } catch (e) {
        // Mensaje estable: el stderr de pdftotext puede llevar la ruta del
        // temporal. El detalle queda en el log del servidor.
        console.warn('[parsing-api/bank-statements] PDF text extraction failed:', e.message)
        return fail(res, 422, 'PDF_TEXT_EXTRACTION_FAILED', 'Failed to extract text from the uploaded PDF')
      }
    }

    // Verify it's a bank statement PDF before parsing
    let kind
    try {
      kind = classifyFile(originalName, { layout, raw })
    } catch (e) {
      throw serverError(`classifyFile failed for ${originalName}: ${e.message}`, e)
    }
    if (kind !== 'pdf-statement') {
      return fail(res, 422, 'NOT_A_STATEMENT', 'PDF is not a recognized bank statement', {
        detected_type: kind,
        text_source:   textSource,
      })
    }

    return res.json(parsePdf(layout, raw, originalName, textSource))
  }

  // Inalcanzable con el fileFilter actual, pero se mantiene explícito.
  return fail(res, 415, 'UNSUPPORTED_FILE_TYPE', `Unsupported file type: .${ext}`)
})

// ── Parsers ───────────────────────────────────────────────────────────────────

function parseCsv(tmpPath, fileName) {
  const content = readFileContent(tmpPath)
  const result  = detectAndParseCsv(content, fileName)
  // detectAndParseCsv devuelve el array de filas; cuando además emita
  // `warnings`/`verification` vendrán colgados de él (arrays con propiedades) o
  // en un objeto `{rows, warnings}` — ambas formas se soportan.
  const rows = Array.isArray(result) ? result : (result?.rows || [])

  if (!rows.length) throw httpError(422, 'No transactions found in CSV', { code: 'NO_TRANSACTIONS' })

  const banco  = rows[0]?.banco            || null
  const cuenta = rows[0]?.tarjeta_cuenta   || null
  const moneda = rows[0]?.moneda           || 'DOP'

  const stmt = persist({
    statement: { source_file: fileName, banco, cuenta, moneda, file_type: 'csv' },
    transactions: rows,
    textSource: 'extracted',
  })

  return buildResponse({ fileType: 'csv', banco, cuenta, moneda, transactions: rows, stmt, textSource: 'extracted', source: result })
}

function parseXls(tmpPath, fileName) {
  const result = detectAndParseXls(tmpPath, fileName)
  const { rows = [], banco, cuenta } = result

  if (!rows.length) throw httpError(422, 'No transactions found in XLS/XLSX', { code: 'NO_TRANSACTIONS' })

  const moneda = rows[0]?.moneda || 'DOP'

  // 'xlsx' → 'xls': lo hace normalizeFileType() dentro de persistStatement().
  // Escribir la extensión cruda violaba el CHECK(file_type IN ('csv','pdf','xls')).
  const stmt = persist({
    statement: { source_file: fileName, banco, cuenta, moneda, file_type: normalizeFileType(fileName) || 'xls' },
    transactions: rows,
    textSource: 'extracted',
  })

  return buildResponse({ fileType: 'xls', banco, cuenta, moneda, transactions: rows, stmt, textSource: 'extracted', source: result })
}

function parsePdf(layout, raw, fileName, textSource) {
  const result = detectAndParsePdf(layout, raw, fileName)
  const { transactions = [], fechaCorte, bankId, cardType, cardLast4, billing } = result

  if (!transactions.length) throw httpError(422, 'No transactions parsed from PDF', { code: 'NO_TRANSACTIONS' })

  const banco  = transactions[0]?.banco          || null
  const cuenta = transactions[0]?.tarjeta_cuenta || null
  const moneda = transactions[0]?.moneda         || 'DOP'

  // Statement month = 1 month before fechaCorte
  let mesEstado = null
  if (fechaCorte) {
    const [y, m] = fechaCorte.split('-').map(Number)
    mesEstado = m === 1
      ? `${y - 1}-12`
      : `${y}-${String(m - 1).padStart(2, '0')}`
  }

  const stmt = persist({
    statement: {
      source_file:              fileName,
      banco, cuenta, moneda,
      fecha_corte:              fechaCorte                  || null,
      mes_estado:               mesEstado                   || null,
      file_type:                'pdf',
      bank_id:                  bankId                      || null,
      card_type:                cardType                    || null,
      card_last4:               cardLast4                   || null,
      billing_fecha_limite:     billing?.fechaLimitePago    || null,
      billing_pago_minimo_dop:  billing?.pagoMinimoDop      ?? null,
      billing_pago_minimo_usd:  billing?.pagoMinimoUsd      ?? null,
      billing_balance_corte_dop: billing?.balanceCorteDop   ?? null,
      billing_balance_corte_usd: billing?.balanceCorteUsd   ?? null,
    },
    transactions,
    textSource,
  })

  return buildResponse({
    fileType: 'pdf', banco, cuenta, moneda,
    fechaCorte, bankId, cardType, cardLast4, billing,
    transactions, stmt, textSource, source: result,
  })
}

// ── DB helpers ────────────────────────────────────────────────────────────────

/**
 * La persistencia la hace `db.persistStatement()`, no un INSERT propio de la
 * ruta: esa función normaliza `file_type` ('xlsx' → 'xls'), canonicaliza
 * `banco`/`bank_id` con banks.js, redondea montos con money.js, deriva
 * `tx_count` de las filas reales y mete cabecera + transacciones en UNA
 * transacción — antes eran dos INSERT independientes, así que un fallo a mitad
 * dejaba una cabecera sin transacciones.
 *
 * `text_source` NO es una columna de `bank_statements` todavía, y añadirla es
 * una migración de db.js (propiedad de otro módulo). Mientras tanto se escribe
 * con un UPDATE posterior SÓLO si la columna existe: el día que la migración
 * la añada, esto empieza a persistir solo, sin tocar esta ruta.
 */
const HAS_TEXT_SOURCE = db.columnNames('bank_statements').includes('text_source')

const _updateTextSource = HAS_TEXT_SOURCE
  ? db.prepare('UPDATE bank_statements SET text_source = ? WHERE id = ?')
  : null

function persist({ statement, transactions, textSource }) {
  let result
  try {
    result = db.persistStatement({ statement, transactions })
  } catch (e) {
    // 5xx: el mensaje de better-sqlite3 lleva la ruta del fichero de base de
    // datos y el nombre de la columna. Se registra, nunca se serializa.
    throw serverError(`persistStatement failed for ${statement.source_file}: ${e.message}`, e)
  }

  if (_updateTextSource && !result.deduped) {
    try { _updateTextSource.run(textSource || 'extracted', result.statementId) }
    catch (e) { console.error('[parsing-api/bank-statements] could not record text_source:', e.message) }
  }
  return result
}

// ── Response builder ──────────────────────────────────────────────────────────

function buildResponse({ fileType, banco, cuenta, moneda, fechaCorte, bankId, cardType, cardLast4, billing, transactions, stmt, textSource, source }) {
  return attachWarnings({
    file_type:    fileType,
    fileType,                                  // alias camelCase — clientes vivos
    banco:        banco    ?? null,
    cuenta:       cuenta   ?? null,
    moneda:       moneda   ?? 'DOP',
    fecha_corte:  fechaCorte ?? null,
    bank_id:      bankId   ?? null,
    card_type:    cardType ?? null,
    card_last4:   cardLast4 ?? null,
    billing:      billing  || null,
    // De dónde salió el texto que se parseó y se auditó.
    text_source:  textSource || 'extracted',
    text_source_persisted: HAS_TEXT_SOURCE,
    transactions,
    meta: {
      statement_id: stmt.statementId,
      statementId:  stmt.statementId,          // alias camelCase — clientes vivos
      source_file:  stmt.source_file,
      tx_count:     transactions.length,
      txCount:      transactions.length,       // alias camelCase — clientes vivos
      // persistStatement() deduplica por clave de negocio: true significa que
      // este archivo ya estaba registrado y se devolvió el id existente.
      deduped:      stmt.deduped,
    },
  }, source)
}

module.exports = router
