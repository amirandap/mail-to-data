# mail-to-data

Stateless microservice that detects the bank/format of a statement, invoice,
or receipt file and returns normalized transaction rows. It works on its own, or as
the document reader for [Home Ledger](https://github.com/amirandap/home-ledger).

## What it does NOT do

- It does not poll email itself (no IMAP/Gmail connection). Ingestion is the
  caller's job — an n8n Gmail Trigger (or IMAP poller, or anything else) reads
  the mailbox and sends this service either a file buffer (`POST /pipeline`)
  or a single email's from/subject/text (`POST /email-transaction`).
- It does not write to any tenant's production database (Odoo, MySQL,
  whatever). It only keeps a local SQLite copy for audit/dedup on its own
  disk. The caller is responsible for taking the returned rows and inserting
  them wherever they need to land.
- It has no concept of "tenant" yet — one deployment = one set of templates
  and one audit DB. Run one instance per tenant (e.g. one container per
  client) until there's a concrete second use case that justifies building
  multi-tenant routing.
- Templates and parsers never hardcode a specific account/card number or
  account-holder name. Every template's `tarjeta_cuenta` is `null` — the
  actual account/card number is extracted per-file from the statement content
  itself (see "Response shape" below), so the same template correctly serves
  any account of that bank/format, for any tenant. The one exception is the
  account holder's name occasionally repeated as PDF header/footer noise
  (Scotiabank) — that's genuinely tenant-specific and has no generic
  detection, so it's an opt-in env var (`PDF_STATEMENT_HOLDER_NAME`, see
  `.env.example`) rather than hardcoded.

## Supported banks / formats today

Banreservas (XLS, recibos), Banco Popular
(CSV, PDF), Scotiabank RD (PDF tarjeta y ahorro, pago instante, transferencia
propia), Apple receipts, Altice/Claro bills. Adding a new bank is a template
JSON (`templates/*.json`) + an engine entry in `pipeline.js`'s `ENGINES` — no
other code needs to change. See the comment block at the top of `pipeline.js`.

## Endpoints

| Route | Purpose |
|---|---|
| `POST /pipeline` | Unified import pipeline — auto-detects bank/format, returns `{ template, banco, cuenta, fecha_corte, billing, txCount, rows, meta, statementId }`. Optional `?templateId=` to force a template, `?dryRun=true` to skip the local audit insert. |
| `GET /pipeline/templates` | List all available format templates |
| `GET /pipeline/templates/:id` | A single template definition |
| `POST /bank-statements` | Legacy-shaped parse endpoint (CSV/XLS/PDF) |
| `POST /invoices` | Parse bill PDFs |
| `POST /receipts` | Parse receipt PDFs |
| `POST /email-transaction` | Parse a single **per-transaction bank notification email** (JSON body: `from`, `subject`, `text`/`html`, `date`) — the real-time counterpart to `/pipeline`, for banks that email an alert per transaction well before the monthly statement exists. Returns `{ matched, template, transaction }`; `matched: false` when the sender isn't a known bank or no template recognized the email. |
| `GET /email-transaction/templates` | List available email-notification templates |
| `POST /invoice-xml` | Parse a Dominican **e-CF invoice XML** (multipart, field `file`) — deterministic, no OCR/AI. Any vendor sending e-CF already gives structured, digitally-signed RNC/NCF/amounts/line-items. Returns `{ matched, source: 'ecf-xml', invoice }`. This is the fast path for invoice extraction: when an email/Slack message includes the `.xml` alongside the PDF, parse the XML here instead of running the PDF through vision — only fall back to AI extraction when no e-CF XML is available (e.g. a photo of a paper receipt). |
| `POST /invoice-qr` | Scan a Dominican invoice **PDF** for its DGII e-CF verification QR (multipart, field `file`), and fetch **DGII's own record** for it — RNC/razón social of both parties, NCF, fecha, montos, and crucially `estado` (`Aceptado`/etc — DGII's own confirmation the e-CF is real, not just what the PDF claims). Renders the PDF to an image (`pdftoppm`) and decodes the QR with pure-JS `jsQR` (no native QR libs — `zbar` segfaults on some platforms). Returns `{ matched, source: 'dgii-qr', qrUrl, record }`; `matched: false` when no QR is found or it doesn't point at DGII's ConsultaTimbre service. |
| `POST /pdf-decrypt` | Receive a **password-protected PDF** (multipart, field `file`), try every key in the key ring (`PDF_PASSWORDS`, comma-separated, plus `PDF_PWD`) and return the PDF **without a password** (`application/pdf`, headers `x-pdf-encrypted` and `x-pdf-key-index` — the key's position, never the key). A PDF that was not encrypted comes back unchanged. `422 PDF_PASSWORD_UNKNOWN` when no key opens it; `422 NOT_A_PDF` when it is not a PDF. Keys are passed to `qpdf` through `--password-file`, never on the command line. |
| `POST /purchase-orders` | Extract a client purchase-order PDF via Claude vision (multipart, field `file`). Returns the normalized PO plus line items. Overriding `system_prompt` or `tool_schema` requires `x-admin-key` (see Security); `model` needs no admin key but must be in `PO_ALLOWED_MODELS`. This is the only endpoint that costs money per request. |
| `GET /schemas/bank-statement` | JSON Schema of the request/response for `/bank-statements` |
| `GET /schemas/invoice` | JSON Schema of the request/response for `/invoices` |
| `GET /schemas/purchase-order` | JSON Schema of the request/response for `/purchase-orders` |
| `POST /pipeline/templates/reload` | Hot-reload the template registry from disk. Requires `x-admin-key`. |
| `GET /health` | Health check (always open, no auth) |

### Warnings: when a parse succeeded but the result is suspect

Every parser that can tell its own output is questionable now says so instead
of writing to stdout and returning `200 OK` anyway. When present, responses
carry a `warnings` array; the status code does **not** change, so existing
clients keep working — but a caller that cares about correctness should check
it before booking anything.

| `code` | Meaning |
|---|---|
| `VERIFICATION_MISMATCH` | The parsed transactions don't add up to the totals printed on the statement itself |
| `SIGN_UNDETERMINED` | Couldn't tell debit from credit for a row; `monto` is unsigned and the row is flagged |
| `DATE_OUT_OF_PERIOD` | A transaction date falls outside the statement's own period |
| `NO_CUTOFF_DATE` | The statement header didn't parse, so dates can't be anchored to a year |
| `CURRENCY_ASSUMED` | Currency wasn't stated explicitly and was assumed |
| `DEDUP_DROPPED` | Identical-looking rows were collapsed; legitimate duplicate charges may be among them |
| `SENDER_UNVERIFIED` | (email) No DKIM result supplied — the `From` header is unauthenticated and forgeable |

### Priority when multiple invoice extraction methods are available

**`/invoice-qr` > `/invoice-xml` > vision (Claude, etc.)** — in that order. The QR hits DGII's own live record (most authoritative, includes acceptance status); the XML is DGII-signed but doesn't confirm current status; vision is a last resort for paper receipts with neither.

All file-upload endpoints (`/pipeline`, `/bank-statements`, `/invoices`,
`/receipts`) take `multipart/form-data` with the file in a `file` field.
`/email-transaction` takes plain JSON instead — there's no file, just the
email's own text.

### Response shape (`POST /pipeline`)

`banco`, `cuenta`, `fecha_corte`, and `billing` are always derived from the
parsed file content (never from the static template) so a caller — an n8n
workflow deciding which downstream system/table to write to, a script, another
backend — can route a statement without knowing its bank/account in advance:

```json
{
  "template": { "id": "popular-ahorro", "name": "Popular — Cuenta de Ahorro" },
  "banco": "popular",
  "cuenta": "000000001",
  "fecha_corte": "2026-07-05",
  "billing": { "fechaLimitePago": "2026-07-25", "pagoMinimoDop": 1075.00, "balanceCorteDop": 21500.00 },
  "txCount": 2,
  "rows": [ { "fecha": "01/07/2026", "concepto": "...", "monto": 10000, "tarjeta_cuenta": "000000001", "banco": "popular", "tipo": "ingreso" } ],
  "statementId": 1
}
```

`billing` is `null` for account/CSV formats that don't have a payment due date
concept (savings/checking accounts) — it's populated for credit card
statements (Popular and Scotiabank PDF engines).

### Response shape (`POST /email-transaction`)

```json
{
  "matched": true,
  "template": { "id": "popular-consumo", "banco": "Popular" },
  "transaction": {
    "kind": "transaction",
    "id_externo": "a1b2c3d4e5f60718",
    "fecha": "09/07/2026", "fecha_us": "07/09/2026", "fecha_iso": "2026-07-09",
    "concepto": "SUPERMERCADO NACIONAL", "monto": -1250, "moneda": "DOP",
    "banco": "Popular", "banco_id": "popular",
    "tarjeta_cuenta": "1234", "tipo": "gasto", "flujo": "debito",
    "origen": null, "destino": null, "total": null,
    "referencia": null, "cuenta_destino": null
  }
}
```

All nine templates emit this exact set of keys — a missing value is `null`,
never an absent property, so a consumer never has to distinguish `undefined`
from `null`.

Four fields to know about:

- **`banco_id`** is the canonical id (`popular`, `scotiabank`, `banreservas`);
  **group and route on this one**. `banco` keeps the display name the bank
  itself uses, because that's what existing callers consume.
- **`flujo`** (`credito`/`debito`) is the accounting direction, and it's what
  the sign of `monto` is derived from. It exists separately from `tipo`
  because `tipo` mixes direction (`ingreso`/`gasto`) with category
  (`transferencia`/`nomina`) — so filtering on `tipo === 'ingreso'` silently
  misses payroll. Don't confuse it with `direccion`, which is a postal address.
- **`origen`** is the counterparty that *sent* the money. Credit notices used
  to store the sender in `destino`, inverting that field's meaning.
- **`id_externo`** is a stable hash of the transaction, so a caller retry
  doesn't book it twice.

Covers 9 email formats today (Banreservas: aviso de transferencia, nómina,
recibo de app; Popular: consumo con TC, pago al instante saliente;
Scotiabank: pago al instante **recibido** y **enviado**, consumo con TC,
transferencia entre cuentas propias). Templates whose email just announces
"your PDF statement is ready" are intentionally excluded here — that's the
`/pipeline` file-parsing job, not this one. `email-parsers/pipeline.js`'s
header comment explains how to add a new email format.

### Sender verification (important)

The `From` header is free text and forgeable. The service validates it by
**anchored domain suffix** — `"scotiabank.com" <attacker@gmail.com>` and
`attacker@scotiabank.com.evil.ru` are both rejected — but that is not
authentication.

Pass a `dkim` object (`{ "result": "pass", "domain": "scotiabank.com" }`) from
whatever reads the mailbox. With it, a mismatched or failing signature is
rejected outright. Without it the transaction still comes back, carrying a
`SENDER_UNVERIFIED` warning: treat that output as a **proposal to reconcile
against the statement**, not as a booked entry. Anyone who can email the
watched mailbox can otherwise propose a transaction.

Adding a new bank's `categoria_id` or similar tenant-specific enrichment does
**not** belong in these templates — they return bank-agnostic transaction
data only. Do that mapping in the caller (e.g. an n8n Code node) so the
service stays reusable across tenants with different category schemas.

## Running locally

```bash
cp .env.example .env
# Set API_KEY, REGISTRY_DB_PASSWORD and REGISTRY_DB_ROOT_PASSWORD in .env.
docker compose up --build
# http://127.0.0.1:3002/health
```

The Compose stack is the local development environment: it runs the API,
MariaDB, and the registry migrations. The API is published on `127.0.0.1` only.
An OCR fallback for scanned documents is optional and off unless
`OCR_WORKER_URL` points at a worker you run. `npm start` is for an existing
MariaDB instance; configure all `REGISTRY_DB_*` values before using it.

Use `npm ci`, not `npm install`: `xlsx` is pulled from SheetJS's own CDN
rather than the npm registry (see below), and only `npm ci` aborts the install
when the downloaded tarball doesn't match the lockfile's integrity hash.

Requires `pdftotext` and `qpdf` on `PATH` (poppler-utils) for PDF parsing —
see the Dockerfile for the exact packages.

```bash
npm test          # node --test, no test dependencies
npm run check     # syntax check across every JS file in the repo
npm run test:cov  # with coverage
```

## Running in Docker

Use the same Compose file for a self-contained deployment, or supply an
external MariaDB through `REGISTRY_DB_*`; the registry is mandatory in both
cases.

**Mount the volume.** Without `-v`, the SQLite audit database lives in the
container's writable layer and is silently recreated empty on every redeploy —
the whole audit history disappears with no error. The image declares
`VOLUME /data` and points `DATA_DIR` at it.

The container binds `0.0.0.0`, so it **will refuse to start without
`API_KEY`** in your `.env`. That's deliberate.

### Why `xlsx` comes from a CDN and not npm

npm only ever published up to `xlsx@0.18.5`, which carries CVE-2023-30533
(prototype pollution) and CVE-2024-22363 (ReDoS). SheetJS stopped publishing
to the registry, so `0.20.3` from their own CDN is the *safest available*
option, not a shortcut. **Don't "fix" this by downgrading to the registry
version.** The tradeoff is that `npm audit` can't see this package, so watch
`https://cdn.sheetjs.com/` manually.

## Security

**`npm start` binds to `127.0.0.1` and has no auth by default** — safe for
same-host callers. **`docker run` binds to `0.0.0.0`**, because that's the
whole point of running it in a container network.

Behind a reverse proxy, set `TRUST_PROXY=1` so rate limits are per client
rather than per proxy. Without a proxy, leave it empty.

`POST /v1/parse` only sends a document to OpenAI when the request selects
`module=purchase-order` or its parser; `module=auto` never does.

The service now **refuses to start** when `BIND_ADDR` is non-loopback and
`API_KEY` is unset, instead of printing a warning nobody reads in a container
log. Set `API_KEY` (`openssl rand -hex 32`) for any network-reachable
deployment; every request except `/health` then requires a matching
`x-api-key` header.

`ADMIN_API_KEY` is a **separate** key for two administrative operations:
reloading templates at runtime (`POST /pipeline/templates/reload`) and
overriding the `system_prompt` / `tool_schema` of `POST /purchase-orders`.
Those parameters control what gets asked of the model and under which schema,
so an ordinary caller must not be able to touch them — without the key the
endpoint is an open proxy to Claude billed to this account. It **fails
closed**: unset, those operations return 403.

### Data this service persists

It keeps a local SQLite copy for audit and deduplication. That copy contains
account numbers, `card_last4`, balances, per-transaction descriptions
(merchants and counterparties), and for purchase orders the client's email,
name, RNC and addresses. There is **no encryption at rest and no automatic
retention policy** — `purgeOlderThan(days)` and `purgeExtractionResults(days)`
are exported from `db.js` but nothing calls them. Mount `/data` on an
encrypted volume and decide a retention window before pointing real client
traffic at this.

## License

[AGPL-3.0](LICENSE).
