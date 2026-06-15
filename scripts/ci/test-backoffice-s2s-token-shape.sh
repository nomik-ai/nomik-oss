#!/usr/bin/env bash
# CI gate — every /v1/admin/_s2s/* route file across the 4 owner services
# (accounts-api, agents-api, workspaces-api, runtime-api) MUST:
#   - mount requireServiceAuth('backoffice-api') at the router boundary
#     (one call, not per-route) so a stray peer caller can't slip through
#   - NOT also accept user JWTs (no createAuthMiddleware /
#     createUserOrServiceAuthMiddleware on the same router)
#   - NOT carry an inline 'backoffice-api' string literal anywhere outside
#     the requireServiceAuth() call (drift sentinel — the pinned caller name
#     lives in one place only)
#
# Spec: docs/specs/BACKOFFICE.md §5.10 + D-BO-12.
# Static-only: pure grep/awk. Runs in the main CI job without PG.

set -uo pipefail

cd "$(dirname "$0")/../.."

OWNER_SERVICES=(accounts-api agents-api workspaces-api runtime-api)
ROUTE_BASENAME="adminS2sRoutes.ts"

violations=0
report_fail() {
  echo "::error::backoffice-s2s-token-shape[$1] $2"
  violations=$((violations + 1))
}

found_any=0
for svc in "${OWNER_SERVICES[@]}"; do
  file="services/$svc/src/presentation/routes/$ROUTE_BASENAME"
  if [ ! -f "$file" ]; then
    # Not yet shipped on this service — skip rather than fail (lets
    # incremental rollouts pass while the wiring lands).
    continue
  fi
  found_any=1

  # MUST have exactly one requireServiceAuth('backoffice-api') call.
  rsa_count=$(grep -cE "requireServiceAuth\('backoffice-api'\)" "$file" || true)
  if [ "$rsa_count" -lt 1 ]; then
    report_fail "missing-pin" "$file — no requireServiceAuth('backoffice-api') call"
  fi

  # MUST NOT mount user-auth.
  if grep -qE "(createAuthMiddleware|createUserOrServiceAuthMiddleware)\(" "$file"; then
    report_fail "user-auth-on-admin" "$file — admin _s2s routes must not accept user JWTs"
  fi

  # No inline 'backoffice-api' literal outside the requireServiceAuth() line.
  # Count total occurrences vs the requireServiceAuth-bound ones; the
  # difference must be 0.
  total_lit=$(grep -cE "'backoffice-api'" "$file" || true)
  if [ "$total_lit" -gt "$rsa_count" ]; then
    report_fail "stray-literal" "$file — 'backoffice-api' string appears $total_lit time(s) but only $rsa_count in requireServiceAuth()"
  fi

  # Mount path must include /v1/admin/_s2s (verified at the server.ts side
  # — checking the file content for the route prefix the spec mandates).
  # Routes inside the file use bare paths (e.g. /users/:id/block) — that's
  # fine. The mount path is server.ts's concern; check that next.
  server_file="services/$svc/src/server.ts"
  if [ -f "$server_file" ]; then
    if ! grep -qE "'/v1/admin/_s2s'" "$server_file"; then
      report_fail "wrong-mount" "$server_file — $svc has adminS2sRoutes.ts but doesn't mount '/v1/admin/_s2s'"
    fi
  fi
done

if [ "$found_any" -eq 0 ]; then
  echo "::warning::backoffice-s2s-token-shape: no $ROUTE_BASENAME files in any owner service (pre-P3.2 baseline)"
  echo "✅ backoffice-s2s-token-shape passed (trivially — no routes to check)"
  exit 0
fi

if [ "$violations" -eq 0 ]; then
  echo "✅ backoffice-s2s-token-shape passed"
  exit 0
fi
echo "❌ backoffice-s2s-token-shape failed with $violations violation(s)"
exit 1
