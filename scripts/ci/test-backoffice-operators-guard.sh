#!/usr/bin/env bash
# CI gate — the atomic last-active-superadmin guard regression suite
# (services/backoffice-api/test/operators-guard-test.ts), including the
# concurrency race the BACKOFFICE-360 P0 fix exists for. Needs a live PG
# with the backoffice DB migrated; probes first and skips cleanly when
# infra is down (same posture as test-backoffice-db-grants.sh) so the
# no-infra unit job stays green while any infra-bearing job verifies.

set -uo pipefail

cd "$(dirname "$0")/../.."

if ! docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
  echo "⚠️  PG not reachable at agent-v2-postgres — skipping operators-guard gate (exit 0)."
  echo "    In CI, run this step in a job that brings infra up."
  exit 0
fi

if ! docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc \
    "SELECT 1 FROM pg_database WHERE datname='agentworkspace_backoffice'" | grep -q 1; then
  echo "⚠️  agentworkspace_backoffice DB missing — skipping (provision/migrate first)."
  exit 0
fi

pnpm --filter @agentworkspace/backoffice-api exec tsx --test test/operators-guard-test.ts
status=$?
if [ $status -ne 0 ]; then
  echo "::error::backoffice-operators-guard: regression suite failed"
  exit $status
fi
echo "✅ backoffice-operators-guard gate passed"
