# Design notes

[← Back to the README](../README.md)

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
