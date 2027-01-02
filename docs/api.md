# API reference

[← Back to the README](../README.md)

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
