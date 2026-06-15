# Upstream pin — @modelcontextprotocol/server-filesystem

| Field | Value |
|---|---|
| Package | `@modelcontextprotocol/server-filesystem` |
| Version | `2026.1.14` |
| npm shasum | `cc7ba7e0e34aafd153048e8a213c7030b953d683` |
| Tarball URL | https://registry.npmjs.org/@modelcontextprotocol/server-filesystem/-/server-filesystem-2026.1.14.tgz |
| Upstream source | https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem |
| Vendored at | 2026-06-01 |
| Reason | MCP-IN-PROCESS-COLLAPSE Phase 7c — refactor to expose `createFilesystemServer(allowedDirs)` for InMemoryTransport pairing |

## What's vendored

| File | Source | Modified? |
|---|---|---|
| `src/lib.js` | upstream `dist/lib.js` | NO — byte-equivalent |
| `src/path-utils.js` | upstream `dist/path-utils.js` | NO — byte-equivalent |
| `src/path-validation.js` | upstream `dist/path-validation.js` | NO — byte-equivalent |
| `src/roots-utils.js` | upstream `dist/roots-utils.js` | NO — byte-equivalent |
| `src/index.js` | upstream `dist/index.js` | YES — refactored to factory + stdio-bin split |

The 4 helper files are untouched. The refactor lives only in `src/index.js` and is **transport-only** — all 14 tool bodies, schemas, MCP-roots handlers, and notification wiring are verbatim from upstream 2026.1.14. The factory just wraps the McpServer-construction-plus-tool-registration block so a caller can pair it with any Transport (the worker uses `InMemoryTransport.createLinkedPair()`; the legacy stdio bin keeps using `StdioServerTransport`).

## Refreshing the pin

When upstream ships a new version that we want:

1. `curl -sL https://registry.npmjs.org/@modelcontextprotocol/server-filesystem/-/server-filesystem-<version>.tgz -o /tmp/pkg.tgz`
2. `tar -xzf /tmp/pkg.tgz -C /tmp/inspect`
3. `diff /tmp/inspect/package/dist/lib.js src/lib.js` (etc) — copy any non-trivial changes verbatim
4. `diff /tmp/inspect/package/dist/index.js src/index.js` — re-apply the factory refactor on top of the new upstream
5. Bump version in `package.json` to `<version>-vendored`
6. Update this file (version + shasum + date)
7. Re-run the rig to confirm no behavior delta vs prior pin
