'use strict'
/**
 * server.js — mail-to-data
 *
 * Stateless HTTP microservice: detects the bank/format of a statement,
 * invoice, or receipt file and returns normalized transaction rows.
 * Persists a local audit copy (its own SQLite, db.js) for dedup/debugging —
 * it does not write to any tenant's production database. Callers (a script,
 * an n8n workflow, a backend) are responsible for inserting the returned
 * rows wherever they need to land (Odoo, a DB, a spreadsheet, etc.).
 *
 * Endpoints:
 *   POST /pipeline                 — unified import pipeline (auto-detects format)
 *   GET  /pipeline/templates       — list available format templates
 *   GET  /pipeline/templates/:id   — a single template definition
 *   POST /bank-statements          — legacy-shaped parse endpoint (CSV/XLS/PDF)
 *   POST /invoices                 — parse bill PDFs (Altice, Claro, ...)
 *   POST /receipts                 — parse receipt PDFs (Apple, Banreservas, Scotiabank)
 *   POST /email-transaction        — parse a single per-transaction bank notification email
 *   GET  /email-transaction/templates — list available email-notification templates
 *   POST /invoice-xml              — parse a Dominican e-CF invoice XML (deterministic, no AI)
 *   POST /invoice-qr               — scan a PDF for its DGII e-CF QR and fetch DGII's own record
 *   POST /pdf-decrypt              — try the key ring (PDF_PASSWORDS) and return the PDF without a password
 *   POST /purchase-orders          — extract a client PO PDF via Claude vision (no fixed template)
 *   GET  /health
 *
 * Configuration lives in config.js (the only module that loads dotenv).
 *
 * Importing this module is side-effect free apart from wiring the Express app:
 * it exports `{ app }` and only listens (and only validates the deployment,
 * possibly exiting) when run as the main module. Tests depend on that.
 */

const crypto    = require('crypto')
const express   = require('express')
const cors      = require('cors')
const helmet    = require('helmet')
const rateLimit = require('express-rate-limit')
const multer    = require('multer')

const config = require('./config')

const routeBankStatements  = require('./routes/bank-statements')
const routeInvoices        = require('./routes/invoices')
const routePipeline        = require('./routes/pipeline')
const routeReceipts        = require('./routes/receipts')
const routeEmailTransaction = require('./routes/email-transaction')
const routeInvoiceXml      = require('./routes/invoice-xml')
const routeInvoiceQr       = require('./routes/invoice-qr')
const routePdfDecrypt      = require('./routes/pdf-decrypt')
const routePurchaseOrders  = require('./routes/purchase-orders')
const { createParseRouter } = require('./parsing-api/api/parse-route')
const { createDefaultParseRouter } = require('./parsing-api/bootstrap')
const {
  BankStatementRequestSchema,
  BankStatementResponseSchema,
  InvoiceRequestSchema,
  InvoiceResponseSchema,
  PurchaseOrderRequestSchema,
  PurchaseOrderResponseSchema,
} = require('./schemas')

const app = express()
const parsingApi = createDefaultParseRouter()

// Behind a reverse proxy, set TRUST_PROXY=1 so req.ip comes from
// X-Forwarded-For; otherwise every client shares the proxy's rate-limit bucket.
// Off by default: without a proxy, that header is whatever the caller sends.
app.set('trust proxy', config.TRUST_PROXY)

app.use(helmet({ contentSecurityPolicy: false }))

// ── CORS ──────────────────────────────────────────────────────────────────────
// Parsed once at boot, not per request. Denials return `false` (no CORS headers,
// the browser blocks it) instead of an Error, which Express would turn into 500.
const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
const ALLOWED_ORIGINS  = config.CORS_ALLOWED_ORIGINS

app.use(cors({
  origin: (origin, cb) => {
    // Internal service: allow server-to-server (no origin) or localhost by default.
    // Set CORS_ALLOWED_ORIGIN to a comma-separated list to allow specific callers.
    const ok = !origin || LOCALHOST_ORIGIN.test(origin) || ALLOWED_ORIGINS.includes(origin)
    cb(null, ok)
  },
}))

// ── Rate limiting ─────────────────────────────────────────────────────────────
const limiter = (limit) => rateLimit({
  windowMs: 60 * 1000,
  limit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down.' },
})

// /health is excluded so an orchestrator's healthcheck can never be throttled
// out by a noisy caller sharing the same source IP.
app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 200,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => req.path === '/health',
  message: { error: 'Too many requests, slow down.' },
}))

// Expensive endpoints get their own, much tighter bucket: /purchase-orders
// burns Claude vision tokens per call, /invoice-qr rasterizes a PDF at 300 dpi
// and then hits DGII.
app.use('/purchase-orders', limiter(10))
app.use('/invoice-qr',      limiter(20))
app.use('/pdf-decrypt',     limiter(30))

// ── Body parsing ──────────────────────────────────────────────────────────────
// /email-transaction receives full HTML email bodies, which blow past the 10kb
// default. Mounted first so the global parser below is a no-op for that path.
app.use('/email-transaction', express.json({ limit: config.UPLOAD_LIMITS.emailBody }))
app.use(express.json({ limit: config.UPLOAD_LIMITS.jsonBody }))

// ── Auth ──────────────────────────────────────────────────────────────────────
// API_KEY is mandatory whenever the service is reachable from outside loopback
// — that is enforced at startup (assertSecureDeployment) rather than here, so
// that a missing key can never silently degrade into an open service.
// Comparison is constant-time and length-safe: both sides are hashed to a fixed
// 32 bytes first, so timingSafeEqual never throws on a length mismatch and the
// key's length is not leaked.
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest()

function apiKeyMatches(provided) {
  const expected = config.API_KEY
  if (!expected || !provided) return false
  return crypto.timingSafeEqual(sha256(provided), sha256(expected))
}

app.use((req, res, next) => {
  if (req.path === '/health') return next() // healthcheck stays open
  if (!config.API_KEY) {                    // loopback-only dev; guarded at startup
    // A web page open in the same machine must not be able to drive a keyless service.
    return req.get('origin') ? res.status(403).json({ error: 'Set API_KEY to call this service from a browser' }) : next()
  }
  if (!apiKeyMatches(req.get('x-api-key'))) {
    return res.status(401).json({ error: 'Missing or invalid x-api-key header' })
  }
  next()
})

// ── Routes ────────────────────────────────────────────────────────────────────

app.use('/bank-statements',   routeBankStatements)
app.use('/invoices',          routeInvoices)
app.use('/pipeline',          routePipeline)
app.use('/receipts',          routeReceipts)
app.use('/email-transaction', routeEmailTransaction)
app.use('/invoice-xml',       routeInvoiceXml)
app.use('/invoice-qr',        routeInvoiceQr)
app.use('/pdf-decrypt',       routePdfDecrypt)
app.use('/purchase-orders',   routePurchaseOrders)
app.use('/v1/parse', createParseRouter({ ...parsingApi, maxBytes: config.UPLOAD_LIMITS.statement }))
app.get('/v1/modules', async (_req, res, next) => {
  try { res.json({ modules: await parsingApi.listModules() }) } catch (error) { next(error) }
})

app.get('/schemas/bank-statement', (_req, res) => res.json({
  request:  BankStatementRequestSchema,
  response: BankStatementResponseSchema,
}))

app.get('/schemas/invoice', (_req, res) => res.json({
  request:  InvoiceRequestSchema,
  response: InvoiceResponseSchema,
}))

app.get('/schemas/purchase-order', (_req, res) => res.json({
  request:  PurchaseOrderRequestSchema,
  response: PurchaseOrderResponseSchema,
}))

app.get('/health', (_req, res) => res.json({
  status:  'ok',
  service: 'mail-to-data',
  version: require('./package.json').version,
}))

// ── 404 ───────────────────────────────────────────────────────────────────────
// Must come after every route and before the error handler. Without it Express
// answers a mistyped path with an HTML page, which breaks every caller doing
// `await response.json()`.
app.use((req, res) => {
  res.status(404).json({ error: `Not found: ${req.method} ${req.path}` })
})

// ── Central error handler ─────────────────────────────────────────────────────
/**
 * Map a thrown error to an HTTP status.
 *
 * Contract with the route modules: routes throw errors carrying `err.status`
 * (or `err.statusCode`) for client errors, and set `err.expose = true` when the
 * message is safe to show the caller. Anything without a 4xx status is treated
 * as a bug and answered with a generic 500 — the internal message is logged,
 * never returned.
 */
function statusFor(err) {
  if (err instanceof multer.MulterError) {
    return err.code === 'LIMIT_FILE_SIZE' ? 413 : 400
  }
  // multer fileFilter rejections arrive as plain Errors from the route modules.
  if (typeof err.message === 'string' &&
      (err.message.startsWith('Unsupported file type') || err.message.startsWith('Only PDF'))) {
    return 415
  }
  if (typeof err.message === 'string' && err.message.startsWith('CORS')) return 403

  const status = Number(err.status || err.statusCode)
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status

  return 500
}

app.use((err, _req, res, _next) => {
  const status = statusFor(err)

  if (status >= 500) {
    console.error('[mail-to-data] Unhandled error:', err)
    return res.status(status).json({ error: 'Internal server error' })
  }

  // 4xx: log briefly (no stack — these are caller mistakes, not bugs) and echo
  // the message. err.expose === false lets a route opt out of that explicitly.
  console.warn(`[mail-to-data] ${status}: ${err.message}`)
  const body = { error: err.expose === false ? 'Request rejected' : (err.message || 'Request rejected') }
  if (err.code) body.code = err.code
  res.status(status).json(body)
})

// ── Startup (only when run directly, never on import) ─────────────────────────

const isLoopback = (addr) =>
  addr === '127.0.0.1' || addr === 'localhost' || addr === '::1' || /^127\./.test(addr)

/**
 * Fail closed. The previous build only *warned* when the service listened on a
 * public address with no API_KEY — and the Dockerfile shipped BIND_ADDR=0.0.0.0
 * with no key, so the default deployment was an unauthenticated service
 * exposing every endpoint. Refuse to start instead.
 *
 * Called only from the `require.main` branch: importing server.js (tests) must
 * never exit the process.
 */
function assertSecureDeployment() {
  if (!isLoopback(config.BIND_ADDR) && !config.API_KEY) {
    console.error(
      '[mail-to-data] FATAL: BIND_ADDR=%s is not loopback and API_KEY is not set.\n' +
      '  Every endpoint would be reachable unauthenticated. Set API_KEY ' +
      '(openssl rand -hex 32) or set BIND_ADDR=127.0.0.1.',
      config.BIND_ADDR
    )
    process.exit(1)
  }
}

if (require.main === module) {
  assertSecureDeployment()

  const db = require('./db')

  const server = app.listen(config.PORT, config.BIND_ADDR, () => {
    console.log(`[mail-to-data] listening on http://${config.BIND_ADDR}:${config.PORT}`)
    console.log(`  POST /v1/parse            — modular file parsing API`)
    console.log(`  POST /pipeline            — unified import pipeline`)
    console.log(`  GET  /pipeline/templates  — list available format templates`)
    console.log(`  POST /bank-statements     — legacy parse endpoint`)
    console.log(`  POST /invoices            — parse bill PDFs`)
    console.log(`  POST /receipts            — parse receipt PDFs`)
    console.log(`  POST /email-transaction   — parse a per-transaction bank notification email`)
    console.log(`  POST /invoice-xml         — parse a Dominican e-CF invoice XML`)
    console.log(`  POST /invoice-qr          — scan a PDF for its DGII e-CF QR`)
    console.log(`  POST /purchase-orders     — extract a client PO PDF via Claude vision`)
    console.log(`  GET  /health`)
  })

  // A parse of a big PDF through Claude vision can legitimately take minutes;
  // the Node 18+ default of 300s request / 60s headers is loosened/tightened to
  // bound a stuck upload without cutting off legitimate work.
  server.requestTimeout = 120_000
  server.headersTimeout = 65_000

  // ── Graceful shutdown ───────────────────────────────────────────────────────
  const SHUTDOWN_TIMEOUT_MS = 15_000
  let shuttingDown = false

  function shutdown(reason, exitCode = 0) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[mail-to-data] shutting down (${reason})…`)

    // Hard stop if a request refuses to drain — better a killed process than a
    // container stuck in "Terminating" until the orchestrator SIGKILLs it.
    const forced = setTimeout(() => {
      console.error('[mail-to-data] shutdown timed out, forcing exit')
      process.exit(exitCode || 1)
    }, SHUTDOWN_TIMEOUT_MS)
    forced.unref()

    server.close((err) => {
      if (err) console.error('[mail-to-data] error closing server:', err)
      // Close SQLite last so in-flight requests can finish their writes; a
      // clean close checkpoints the WAL instead of leaving a -wal file behind.
      try {
        if (db && typeof db.close === 'function' && db.open !== false) db.close()
      } catch (e) {
        console.error('[mail-to-data] error closing database:', e)
      }
      clearTimeout(forced)
      process.exit(exitCode)
    })
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT',  () => shutdown('SIGINT'))

  process.on('unhandledRejection', (reason) => {
    console.error('[mail-to-data] Unhandled promise rejection:', reason)
    shutdown('unhandledRejection', 1)
  })

  process.on('uncaughtException', (err) => {
    console.error('[mail-to-data] Uncaught exception:', err)
    shutdown('uncaughtException', 1)
  })
}

module.exports = { app }
