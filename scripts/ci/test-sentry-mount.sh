#!/usr/bin/env bash
# CI gate — Sentry mount contract.
# Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §4.2 S1 + S4 + P1.12.
#
# Two invariants per backend (accounts/agents/workspaces/runtime-api):
#   1. The service's src/instrument.ts exists and calls initSentry().
#   2. The service's src/server.ts imports './instrument' near the top
#      (within the first 12 lines so it runs before any other module is
#      evaluated — required for @sentry/node's auto-instrumentation).
#   3. The service mounts setupExpressErrorHandler(app) so 5xx errors
#      flow through Sentry's 4-arg middleware.
#
# Exits 0 on clean, 1 on any violation. Stdout reports each violation
# by file:line with a one-line reason.

set -uo pipefail

cd "$(dirname "$0")/../.."

violations=0
report() {
  local rule=$1; shift
  echo "::error::sentry-mount[$rule] $*"
  violations=$((violations + 1))
}

BACKENDS=(accounts-api agents-api workspaces-api runtime-api backoffice-api)

for svc in "${BACKENDS[@]}"; do
  echo "▶ ${svc}"
  inst="services/${svc}/src/instrument.ts"
  srv="services/${svc}/src/server.ts"

  # 1. instrument.ts present + calls initSentry
  if [ ! -f "$inst" ]; then
    report "missing-instrument" "$inst not found"
    continue
  fi
  if ! grep -q "initSentry(" "$inst"; then
    report "no-initSentry-call" "$inst does not call initSentry()"
  fi

  # 2. server.ts imports './instrument' in the first 12 lines (must be the
  # FIRST application code so Sentry.init runs before any module evaluates)
  if ! head -12 "$srv" | grep -q "^import './instrument'"; then
    report "no-instrument-preload" "$srv missing \`import './instrument'\` in first 12 lines"
  fi

  # 3. setupExpressErrorHandler is mounted
  if ! grep -q "setupExpressErrorHandler" "$srv"; then
    report "no-error-handler" "$srv does not call setupExpressErrorHandler(app)"
  fi
done

if [ "$violations" -eq 0 ]; then
  echo "✓ sentry-mount: 0 violations across ${#BACKENDS[@]} backends"
  exit 0
fi
echo "✗ sentry-mount: $violations violation(s)"
exit 1
