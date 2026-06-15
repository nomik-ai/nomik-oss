#!/usr/bin/env bash
# CI gate — log hygiene contract.
# Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §4.1 L1–L4 + D-OBS-2 + D-OBS-36.
#
# Two defensive layers run here:
#   1. ESLint enforcement (the real check) — root .eslintrc.json's services/
#      override bans `no-console`, `winston` value imports, and `colorize()`/
#      `simple()` calls. This script runs `eslint` to surface any violations.
#   2. Grep belt-and-suspenders — independent regex passes that catch
#      regressions even if a future override re-enables a banned pattern.
#
# Exits 0 on clean, 1 on any violation. Stdout reports each violation by
# file:line with a one-line reason.

set -uo pipefail

# Move to repo root so the grep paths resolve regardless of caller cwd.
cd "$(dirname "$0")/../.."

violations=0
report_violation() {
  local rule=$1; shift
  echo "::error::log-hygiene[$rule] $*"
  violations=$((violations + 1))
}

# 1. ESLint — services/*/src/**/*.ts, scoped to ONLY the log-hygiene rules
#    so a pre-existing identity-unification violation (the existing
#    no-restricted-syntax req.user check on controllers) doesn't break
#    this gate. The identity-gates job covers that rule separately.
echo "▶ ESLint on services/*/src — no-console, no-winston-import, no-colorize"
if ! pnpm exec eslint 'services/*/src/**/*.ts' --rule 'no-console: error' \
  --rule '"@typescript-eslint/no-restricted-imports": ["error", {"paths":[{"name":"winston","allowTypeImports":true}]}]' \
  --no-eslintrc --parser '@typescript-eslint/parser' \
  --parser-options 'ecmaVersion:2022,sourceType:module' \
  --plugin '@typescript-eslint' \
  --ignore-pattern 'services/*/src/**/*.test.ts' \
  --ignore-pattern 'services/*/src/**/eval/runRetrievalEval.ts' \
  --ignore-pattern 'services/*/src/**/eval/calibrateM3Floor.ts' \
  --ignore-pattern 'services/*/src/**/maintenance/backfillM3Embeddings.ts' \
  --max-warnings 999; then
  report_violation "eslint" "ESLint failures above (no-console / winston-import)"
fi

# 2. Grep guards — independent from ESLint, catch a regressor who weakens the rule.
echo "▶ Grep: no winston.createLogger in services/*/src or agent-runtime/*/src"
matches=$(grep -rnE "winston\.createLogger\(" services/*/src agent-runtime/*/src 2>/dev/null | grep -v "node_modules\|/dist/" || true)
if [ -n "$matches" ]; then
  while IFS= read -r line; do report_violation "grep:winston.createLogger" "$line"; done <<< "$matches"
fi

echo "▶ Grep: no console.* in services/*/src — only injected/module Logger"
# eval/runRetrievalEval.ts, eval/calibrateM3Floor.ts, and maintenance/backfillM3Embeddings.ts are
# operator CLI RUNNERS (invoked via `pnpm run …`) — console IS their interface (human-readable
# metrics / calibration / backfill reports), same dev-tooling category as *.test.ts (excluded in the
# ESLint scan above). The D-OBS gate targets RUNTIME service code; the eval LIBRARY files
# (score/embed/scenarios/evalEnv) stay governed.
matches=$(grep -rnE "console\.(log|error|warn|info|debug)" services/*/src 2>/dev/null | grep -v "node_modules\|/dist/\|eval/runRetrievalEval.ts\|eval/calibrateM3Floor.ts\|maintenance/backfillM3Embeddings.ts" || true)
if [ -n "$matches" ]; then
  while IFS= read -r line; do report_violation "grep:console.*" "$line"; done <<< "$matches"
fi

echo "▶ Grep: no winston.configure in services/*/src (D-OBS-36)"
matches=$(grep -rnE "winston\.configure\(" services/*/src 2>/dev/null | grep -v "node_modules\|/dist/" || true)
if [ -n "$matches" ]; then
  while IFS= read -r line; do report_violation "grep:winston.configure" "$line"; done <<< "$matches"
fi

echo "▶ Grep: no format.colorize() / format.simple() in services/*/src or apps/*/src"
matches=$(grep -rnE "format\.(colorize|simple)\(" services/*/src apps/*/src 2>/dev/null | grep -v "node_modules\|/dist/" || true)
if [ -n "$matches" ]; then
  while IFS= read -r line; do report_violation "grep:format.colorize" "$line"; done <<< "$matches"
fi

# D-OBS-4 / P3.1 — unredacted body slice in log calls. The original incident
# pattern was `body: body.slice(0, 240)` dumping a CF 502 HTML page into a
# logger meta. `redactBody()` is now the platform helper. Match the exact
# anti-pattern (body: <something>.slice(...)) outside redactBody so a
# regressor reintroducing the slice form gets flagged. Much narrower than a
# bare `body:` scan, which catches type definitions / fetch shapes / domain
# columns and is too noisy to be a CI gate.
echo "▶ Grep: no \`body: <expr>.slice()\` in log calls (D-OBS-4)"
matches=$(grep -rnE "body:\s+[a-zA-Z_][a-zA-Z0-9_.]*\.slice\(" services/*/src agent-runtime/*/src 2>/dev/null \
  | grep -v "node_modules\|/dist/" \
  | grep -v "redactBody(" \
  || true)
if [ -n "$matches" ]; then
  while IFS= read -r line; do report_violation "grep:body-slice-unredacted" "$line"; done <<< "$matches"
fi

if [ "$violations" -eq 0 ]; then
  echo "✓ log-hygiene: 0 violations"
  exit 0
fi
echo "✗ log-hygiene: $violations violation(s)"
exit 1
