# MariaDB capability registry

The registry is the release-controlled inventory used by the unified parsing
router. It knows which module, parser, template version and detection rule is
available. It does not store executable parser code or source files.

Run the versioned migrations after setting `REGISTRY_DB_*`:

```sh
npm run registry:migrate
```

Runtime code imports `createRegistryFromEnv()` from `registry/`. It returns
`null` until `REGISTRY_DB_HOST` and `REGISTRY_DB_USER` are configured, allowing
the existing parsers to continue working during the migration. Runtime queries
only read the currently published release.

Use `ReleaseManager` from `registry/releases.js` only from an authenticated
administrative command or future admin route. A publish operation requires a
nonempty draft, retires the previous published release, and records an audit
event. It must not be exposed through a file parsing endpoint.

The initial catalog mirrors the existing deterministic bank parsers and e-CF
XML parser. New parser code belongs in a module in Git; add its inventory,
template bindings, and detection rules to a new migration or an authenticated
release-management workflow.
