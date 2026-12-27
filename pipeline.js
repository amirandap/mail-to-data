'use strict'
/**
 * parsing-api/pipeline.js — Unified Import Pipeline Engine
 *
 * ## Architecture
 *
 * JSON templates (parsing-api/templates/*.json)
 *   → describe metadata: id, name, banco, tarjeta_cuenta, moneda, fileTypes, priority
 *   → reference an engine by name (parser.engine)
 *   → optionally carry human-readable detect hints (for docs, not for detection logic)
 *
 * Engine registry (ENGINES below)
 *   → each engine has:
 *       detect(content|layout, fileName) → boolean   — IS this file mine?
 *       run(input, template)             → { rows, meta }  — parse it
 *   → detect() is the authoritative check; JS regex > JSON string matching
 *
 * Detection cascade (detectTemplate):
 *   1. Pre-filter: keep only templates whose fileTypes include the file extension
 *   2. Sort by template.priority DESC (higher = checked first)
 *   3. For each candidate: call ENGINES[engine].detect(content, layout, fileName)
 *   4. First engine that returns true wins → return that template
 *   5. If nothing matched and file is PDF: fall back to legacy detectAndParsePdf
 *   6. Throw if still unresolved
 *
 * Adding a new bank:
 *   1. Create parsing-api/templates/<id>.json  (metadata + engine name)
 *   2. Add an entry in ENGINES: { detect(text, fileName){...}, run(input, tmpl){...} }
 *   3. Done — the pipeline picks it up on next loadTemplates() call
 *   For simple CSV layouts, use engine "csv-generic" and describe columns in the JSON
 *   — no JS needed.
 */

const fs   = require('fs')
const path = require('path')
const os   = require('os')

const { parseMonto } = require('./money')
const { parseCsvLine } = require('./parsers/utils/csv-utils')
const { readFileContent, detectAndParsePdf, pdfToText, decryptPdf } = require('./parsers')
const popularCsv       = require('./parsers/banks/popular-csv')
const popularPdf       = require('./parsers/banks/popular-pdf')
const scotiabankPdf    = require('./parsers/banks/scotiabank-pdf')
const scotiabankAhorro = require('./parsers/banks/scotiabank-ahorro-pdf')
const banreservasXls   = require('./parsers/banks/banreservas-xls')
const blhAhorro        = require('./parsers/banks/blh-ahorro-pdf')
const scotiaEmpresarial = require('./parsers/banks/scotiabank-empresarial-pdf')
const banreservasTc     = require('./parsers/banks/banreservas-tc-pdf')
const scotiaTcEmpresarial = require('./parsers/banks/scotiabank-tc-empresarial-pdf')
const promericaCuenta   = require('./parsers/banks/promerica-cuenta-pdf')
const banescoCuenta     = require('./parsers/banks/banesco-cuenta-pdf')

const TEMPLATES_DIR = path.join(__dirname, 'templates')

// ── Engine registry ───────────────────────────────────────────────────────────
// Each entry: { detect(content, layout, fileName) → bool, run(input, template) → {rows, meta} }
// detect() is what makes the pipeline know which template to use.
// run()    is what actually parses the file.

const ENGINES = {
  'bsc-credit-pdf': {
    detect(_content, layout) {
      return /FECHA\s+DE\s+CORTE/i.test(layout) && /TOTAL\s+TRANSACCIONES\s+EN\s+(?:RD|US)\$/i.test(layout) && /NUMERO\s+TARJETA/i.test(layout)
    },
    run({ filePath }) {
      const { extractPositionalLines } = require('./parsers/utils/pdf-layout')
      const { parseBscCardStatement } = require('./parsers/banks/bsc-credit-pdf')
      const statement = parseBscCardStatement(extractPositionalLines(filePath))
      return {
        rows: statement.transactions.map(t => ({ fecha: t.date.split('-').reverse().join('/'), fecha_us: `${t.date.slice(5, 7)}/${t.date.slice(8, 10)}/${t.date.slice(0, 4)}`, fecha_posteo: t.postedDate.split('-').reverse().join('/'), concepto: t.description, monto: t.amount, moneda: t.currency, banco: 'santacruz', tarjeta_cuenta: statement.cardNumberMasked, tipo: t.amount < 0 ? 'gasto' : 'ingreso' })),
        meta: { ...statement, bankId: 'santacruz', fechaCorte: statement.closingDate, cardLast4: statement.cardNumberMasked, cardType: 'credit-card' },
      }
    },
  },

  'popular-csv': {
    detect(content, _layout, _fileName, template) {
      // BUG FIX (2026-07-27): popularCsv.detect() always returns a parser
      // function (never null), so `!== null` was always true — this made
      // popular-csv match EVERY csv file regardless of shape, and since
      // popular-ahorro (variant "177", priority 10) sorts before
      // popular-movimientos (variant "movimientos", priority 9), any CSV
      // that was actually "movimientos"-shaped (e.g. a Banreservas export
      // using this same generic header) got force-parsed as "177" and
      // silently returned 0 rows. Each variant now checks its own header.
      const variant = template?.parser?.variant
      if (variant === '177')         return /Fecha Posteo/i.test(content.slice(0, 2000))
      if (variant === 'movimientos') return /Titular,/i.test(content.slice(0, 300))
      // No forced variant declared on the template — fall back to the old
      // any-match behavior (still safe: run() below handles it the same way).
      return popularCsv.detect(content) !== null
    },
    run({ content, fileName }, template) {
      const variant = template.parser?.variant
      if (variant === '177')           return { rows: popularCsv.parseBancoPopular177(content, fileName) }
      if (variant === 'movimientos')   return { rows: popularCsv.parseMovimientos(content, fileName) }
      // No forced variant → let the JS detect pick the right sub-parser
      const parseFn = popularCsv.detect(content)
      if (!parseFn) throw new Error('popular-csv: could not detect variant')
      return { rows: parseFn(content, fileName) }
    },
  },

  'popular-pdf': {
    detect(_content, layout, _fileName) {
      return popularPdf.detect(layout)
    },
    run({ layout, raw, fileName }) {
      const result = popularPdf.parse(layout, raw, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4, billing: result.billing } }
    },
  },

  'scotiabank-pdf': {
    detect(_content, layout, _fileName) {
      return scotiabankPdf.detect(layout)
    },
    run({ layout, fileName }) {
      const result = scotiabankPdf.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4, billing: result.billing } }
    },
  },

  'scotiabank-ahorro-pdf': {
    detect(_content, layout, _fileName) {
      return scotiabankAhorro.detect(layout)
    },
    run({ layout, fileName }) {
      const result = scotiabankAhorro.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4, billing: result.billing } }
    },
  },

  'blh-ahorro-pdf': {
    detect(_content, layout, _fileName) {
      return blhAhorro.detect(layout)
    },
    run({ layout, fileName }) {
      const result = blhAhorro.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4 } }
    },
  },

  'promerica-cuenta-pdf': {
    detect(_content, layout, _fileName) {
      return promericaCuenta.detect(layout)
    },
    run({ layout, fileName }) {
      const result = promericaCuenta.parse(layout, fileName)
      // Los avisos viajan como texto: el validador de /v1/parse los vuelve needs_review.
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4, cuenta: result.accountNo, warnings: result.warnings.map(w => `${w.code}: ${w.detail}`) } }
    },
  },

  'banesco-cuenta-pdf': {
    detect(_content, layout, _fileName) {
      return banescoCuenta.detect(layout)
    },
    run({ layout, fileName }) {
      const result = banescoCuenta.parse(layout, fileName)
      // Los avisos viajan como texto: el validador de /v1/parse los vuelve needs_review.
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4, cuenta: result.accountNo, warnings: result.warnings.map(w => `${w.code}: ${w.detail}`) } }
    },
  },

  'scotiabank-empresarial-pdf': {
    detect(_content, layout, _fileName) {
      return scotiaEmpresarial.detect(layout)
    },
    run({ layout, fileName }) {
      const result = scotiaEmpresarial.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4 } }
    },
  },

  'banreservas-tc-pdf': {
    detect(_content, layout, _fileName) {
      return banreservasTc.detect(layout)
    },
    run({ layout, fileName }) {
      const result = banreservasTc.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4 } }
    },
  },

  'scotiabank-tc-empresarial-pdf': {
    detect(_content, layout, _fileName) {
      return scotiaTcEmpresarial.detect(layout)
    },
    run({ layout, fileName }) {
      const result = scotiaTcEmpresarial.parse(layout, fileName)
      return { rows: result.transactions, meta: { fechaCorte: result.fechaCorte, bankId: result.bankId, cardType: result.cardType, cardLast4: result.cardLast4 } }
    },
  },

  'banreservas-xls': {
    /**
     * Pre-filtro barato por nombre de archivo. NO es la decisión final: en el
     * momento del `detect` el contenido del XLS todavía no se ha leído, así que
     * esto solo sirve para elegir candidato. La verificación real vive en `run`.
     */
    detect(_content, _layout, fileName) {
      return /movimientosde\s*cuenta|banreservas/i.test(fileName)
    },
    /**
     * Verificación por CONTENIDO antes de parsear.
     *
     * Antes, este motor (y `detect.js:detectAndParseXls`) aceptaban cualquier
     * hoja de cálculo y `banreservas-xls.js` estampaba `banco: 'Banreservas'`
     * hardcodeado. Un XLSX de otro banco con las columnas en las mismas
     * posiciones se importaba entero mal etiquetado, en silencio. Ahora el
     * archivo tiene que demostrar que es un Banreservas —etiqueta "Número de
     * cuenta" en la cabecera y una fila cuyo segundo campo sea exactamente
     * "Fecha"— o la petición falla con 422 en vez de producir datos plausibles
     * y falsos.
     */
    run({ filePath, fileName }) {
      const sheetRows = banreservasXls.readSheetRows(filePath)
      if (!banreservasXls.detect(filePath, sheetRows)) {
        const err = new Error(
          `El archivo "${fileName}" no tiene la estructura de un estado de Banreservas ` +
          `(falta la etiqueta "Número de cuenta" o la cabecera de transacciones). ` +
          `Fuerza un template con ?templateId= si sabes cuál corresponde.`,
        )
        err.status = 422
        err.expose = true
        err.code   = 'XLS_NOT_BANRESERVAS'
        throw err
      }
      const result = banreservasXls.parse(filePath, fileName)
      return { rows: result.rows, meta: { banco: result.banco, cuenta: result.cuenta } }
    },
  },

  // Generic CSV engine: format fully described in the JSON template (no JS needed)
  'csv-generic': {
    detect(content, _layout, _fileName, template) {
      if (!template?.detect?.contentContains) return false
      return template.detect.contentContains.every(p => content.includes(p))
    },
    run({ content, fileName }, template) {
      return { rows: _parseGenericCsv(content, fileName, template) }
    },
  },
}

// ── Template loader ───────────────────────────────────────────────────────────

let _templates = null

function loadTemplates() {
  if (_templates) return _templates
  const files = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.json'))
  _templates = files.map(f => {
    const tmpl = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8'))
    tmpl._file = f
    if (tmpl.priority === undefined) tmpl.priority = 0
    return tmpl
  })
  // Sort by priority DESC — higher priority templates are checked first
  _templates.sort((a, b) => (b.priority || 0) - (a.priority || 0))
  return _templates
}

function reloadTemplates() {
  _templates = null
  return loadTemplates()
}

// ── Master detector ───────────────────────────────────────────────────────────

/**
 * Detect which template handles this file.
 *
 * @param {string} fileName
 * @param {string} ext          - 'csv' | 'pdf' | 'xls' | 'xlsx'
 * @param {string} [content]    - decoded text (CSV)
 * @param {string} [layout]     - pdftotext -layout output (PDF)
 * @returns {object|null}       - matched template or null
 */
function detectTemplate(fileName, ext, content = '', layout = '') {
  const templates = loadTemplates()

  for (const tmpl of templates) {
    // Pre-filter by file type (fast, no content needed)
    const types = tmpl.fileTypes || tmpl.detect?.fileTypes || []
    if (types.length && !types.includes(ext)) continue

    const engine = ENGINES[tmpl.parser?.engine]
    if (!engine?.detect) continue

    // Ask the engine: "is this file yours?"
    try {
      if (engine.detect(content, layout, fileName, tmpl)) return tmpl
    } catch {
      // engine.detect threw — treat as no-match
    }
  }
  return null
}

// ── Generic CSV helpers ───────────────────────────────────────────────────────

function _parseGenericCsv(content, fileName, template) {
  const cfg   = template.parser
  const lines = content.split(/\r?\n/)
  let startIdx = 0

  if (cfg.skipUntilRow?.contains) {
    const marker = cfg.skipUntilRow.contains
    startIdx = lines.findIndex(l => l.includes(marker))
    if (startIdx < 0) throw new Error(`csv-generic: header marker "${marker}" not found`)
    startIdx += 1
  } else if (cfg.skipRows) {
    startIdx = cfg.skipRows
  }

  const cols = cfg.columns
  const rows = []

  for (let i = startIdx; i < lines.length; i++) {
    // parseCsvLine respeta las comillas; `split(',')` partía un campo como
    // "1.234,56" en dos y el monto llegaba truncado a _money(). El repo ya
    // tenía el parser correcto en csv-utils, sin usar aquí.
    const parts = parseCsvLine(lines[i]).map(s => s.replace(/^"|"$/g, ''))
    if (parts.length < 2 || !parts[0]) continue

    const row = {
      fecha:          _col(parts, cols.fecha),
      concepto:       _col(parts, cols.concepto),
      monto:          null,
      moneda:         template.moneda || 'DOP',
      banco:          template.banco,
      tarjeta_cuenta: template.tarjeta_cuenta,
      tipo:           'gasto',
    }

    if (cols.monto !== undefined) {
      row.monto = _money(_col(parts, cols.monto))
    } else if (cols.debito !== undefined && cols.credito !== undefined) {
      const deb = _money(_col(parts, cols.debito))
      const cre = _money(_col(parts, cols.credito))
      row.monto = cre ? +cre : -Math.abs(deb)
    }

    if (row.fecha && row.concepto && row.monto !== null && !isNaN(row.monto)) rows.push(row)
  }
  return rows
}

function _col(parts, def) {
  if (def === null || def === undefined) return null
  if (typeof def === 'number') return parts[def] || ''
  return ''
}

/**
 * Delega en la fuente única. Antes esto era una OCTAVA implementación de
 * parseMonto con `parseFloat`, y arrastraba los mismos fallos que las otras
 * siete: `"1.234,56"` daba 1.23456 (error de ×1000) y `"(1,234.56)"` —un
 * débito en notación contable— daba +1234.56, contabilizando un cargo como
 * ingreso. Sobrevivió a la primera pasada porque el motor `csv-generic` no lo
 * usa ningún template hoy, así que era un bug latente esperando al primer
 * template que lo usara.
 */
function _money(s) {
  return parseMonto(s)
}

// ── Main pipeline function ────────────────────────────────────────────────────

/**
 * Spill an uploaded buffer to a private temp directory for the parsers that
 * need a real file path (xlsx, poppler, qpdf).
 *
 * SECURITY: the base name is derived ONLY from the already-validated extension
 * — never from the uploaded file name. `path.join(os.tmpdir(), prefix + name)`
 * treats the untrusted name as path segments, so an `originalname` of
 * "../../../../etc/cron.d/x.pdf" used to resolve to /etc/cron.d/x.pdf and let a
 * caller write anywhere the process could reach.
 *
 * The fresh mkdtemp directory also removes the collision between concurrent
 * requests: two uploads with the same name in the same millisecond previously
 * shared one path, and whichever finished first deleted the other's file
 * mid-parse. Same pattern as parsers/utils/qr-scan.js.
 *
 * @param {Buffer} buffer
 * @param {'pdf'|'xls'|'xlsx'} ext - validated extension, used verbatim
 * @returns {{ dir: string, filePath: string }} caller must
 *   `fs.rmSync(dir, { recursive: true, force: true })` in a `finally`.
 */
function writeTempFile(buffer, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-'))
  const filePath = path.join(dir, `in.${ext}`)
  try {
    fs.writeFileSync(filePath, buffer)
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return { dir, filePath }
}

/**
 * Run the unified import pipeline on a single file.
 *
 * @param {object} params
 * @param {Buffer}  params.buffer       - raw file buffer
 * @param {string}  params.fileName     - original file name
 * @param {string} [params.templateId]  - force a specific template (skip auto-detect)
 * @returns {{ template, rows, meta }}
 */
function runPipeline({ buffer, fileName, templateId, password }) {
  const ext = (fileName.match(/\.([^.]+)$/)?.[1] || '').toLowerCase()
  let template

  if (templateId) {
    template = loadTemplates().find(t => t.id === templateId)
    if (!template) throw new Error(`Template not found: "${templateId}". Run GET /pipeline/templates to list valid IDs.`)
  }

  // ── CSV ───────────────────────────────────────────────────────────────────
  if (ext === 'csv') {
    const content = readFileContent(buffer)
    if (!template) template = detectTemplate(fileName, ext, content, '')
    if (!template) throw new Error(`No template matched CSV file: ${fileName}`)
    const engine = ENGINES[template.parser?.engine]
    if (!engine) throw new Error(`Unknown engine: ${template.parser?.engine}`)
    return { template, ...engine.run({ content, fileName }, template) }
  }

  // ── XLS/XLSX ──────────────────────────────────────────────────────────────
  if (ext === 'xls' || ext === 'xlsx') {
    const { dir, filePath: tmp } = writeTempFile(buffer, ext)
    try {
      if (!template) template = detectTemplate(fileName, ext, '', '')
      if (!template) throw new Error(`No template matched XLS file: ${fileName}`)
      const engine = ENGINES[template.parser?.engine]
      if (!engine) throw new Error(`Unknown engine: ${template.parser?.engine}`)
      return { template, ...engine.run({ filePath: tmp, fileName }, template) }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // ── PDF ───────────────────────────────────────────────────────────────────
  if (ext === 'pdf') {
    const { dir, filePath: tmp } = writeTempFile(buffer, ext)
    try {
      decryptPdf(tmp, password) // no-op if not encrypted
      const { layout, raw } = pdfToText(tmp)

      if (!template) template = detectTemplate(fileName, ext, '', layout)

      if (!template) {
        // Fallback: legacy auto-detect (catches any future PDFs not yet templated)
        const result = detectAndParsePdf(layout, raw, fileName)
        if (!result?.transactions?.length) throw new Error(`No template matched PDF file: ${fileName}`)
        return { template: { id: 'auto-legacy', name: 'Auto-detected (legacy)', banco: null }, rows: result.transactions, meta: result }
      }

      const engine = ENGINES[template.parser?.engine]
      if (!engine) throw new Error(`Unknown engine: ${template.parser?.engine}`)
      return { template, ...engine.run({ layout, raw, filePath: tmp, fileName }, template) }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  throw new Error(`Unsupported file extension: .${ext}`)
}

module.exports = { runPipeline, loadTemplates, reloadTemplates, detectTemplate, ENGINES }
