#!/usr/bin/env bash
# CI gate — backoffice-api AND backoffice-web compile cleanly and produce
# their respective dist/ artifacts.
#
# Why: a tsc / vite build failure in either backoffice surface is invisible
# to the global `pnpm -r --if-present run build` if the workspace filter
# is wrong, AND a silent skip has bitten us before. This gate explicitly
# invokes both builds and asserts the artifacts exist.
#
# Builds:
#   backoffice-api: `tsc -p tsconfig.json && tsc-alias -p tsconfig.json`
#     produces services/backoffice-api/dist/server.js (tsc-alias resolves
#     the `@/*` path mappings). Type-check is implicit in tsc.
#   backoffice-web: `tsc --noEmit` followed by `pnpm exec vite build`
#     produces apps/backoffice-web/dist/index.html (+ assets/). vite uses
#     esbuild for transpilation and does NOT run tsc — a `const x: number
#     = "string"` slips through `vite build` silently. The explicit
#     type-check step is the gate's actual type-safety guarantee.
#
# Spec: docs/specs/BACKOFFICE.md §9 (CI gates inventory).
# Dispatch: docs/specs/BACKOFFICE-P1.6-P1.9-DISPATCH.md §2 P1.9 (api half)
#           + docs/specs/BACKOFFICE-P2-DISPATCH.md §2 P2.2 (web half).

set -uo pipefail

cd "$(dirname "$0")/../.."

echo "── building @agentworkspace/backoffice-api ──"
if ! pnpm --filter @agentworkspace/backoffice-api run build; then
  echo "::error::backoffice-build: backoffice-api build failed"
  exit 1
fi

API_ARTIFACT="services/backoffice-api/dist/server.js"
if [ ! -s "$API_ARTIFACT" ]; then
  echo "::error::backoffice-build: backoffice-api artifact missing or empty: $API_ARTIFACT"
  exit 1
fi

echo "── type-checking @agentworkspace/backoffice-web ──"
if ! pnpm --filter @agentworkspace/backoffice-web run type-check; then
  echo "::error::backoffice-build: backoffice-web type-check failed"
  exit 1
fi

echo "── building @agentworkspace/backoffice-web ──"
if ! pnpm --filter @agentworkspace/backoffice-web run build; then
  echo "::error::backoffice-build: backoffice-web build failed"
  exit 1
fi

WEB_ARTIFACT="apps/backoffice-web/dist/index.html"
if [ ! -s "$WEB_ARTIFACT" ]; then
  echo "::error::backoffice-build: backoffice-web artifact missing or empty: $WEB_ARTIFACT"
  exit 1
fi

echo "✅ backoffice-build passed (artifacts: $API_ARTIFACT + $WEB_ARTIFACT)"
