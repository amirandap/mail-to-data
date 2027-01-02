# Deployment and security

[← Back to the README](../README.md)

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
