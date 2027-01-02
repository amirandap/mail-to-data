# mail-to-data

Give it a bank statement, an invoice, a receipt or a bank alert email, and it returns the transactions as clean JSON. It works on its own, or as the document reader for [Home Ledger](https://github.com/amirandap/home-ledger).

## Supported banks and formats

Banreservas (XLS, recibos), Banco Popular
(CSV, PDF), Scotiabank RD (PDF tarjeta y ahorro, pago instante, transferencia
propia), Apple receipts, Altice/Claro bills. Adding a new bank is a template
JSON (`templates/*.json`) + an engine entry in `pipeline.js`'s `ENGINES` — no
other code needs to change. See the comment block at the top of `pipeline.js`.

## Quick start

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

### Read your first statement

```bash
curl -H "x-api-key: $API_KEY" -F file=@statement.pdf http://127.0.0.1:3002/pipeline
```

You get back the bank, the account, the cut-off date and one row per transaction. Check the `warnings` field before you book anything.

## Before you expose it

- It keeps a local copy of what it parses, with account numbers, **not encrypted**. Use an encrypted volume.
- A network-reachable deployment needs `API_KEY`; the service refuses to start without it.
- A bank email without a DKIM result is a proposal to reconcile, not a booked entry.

## Documentation

| I want to | Read |
|---|---|
| See every endpoint, the response shapes and the warnings | [docs/api.md](docs/api.md) |
| Deploy it and secure it | [docs/operations.md](docs/operations.md) |
| Know what it does not do, and why | [docs/design.md](docs/design.md) |

## License

[AGPL-3.0](LICENSE).
