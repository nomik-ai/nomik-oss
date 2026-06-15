#!/usr/bin/env bash
# CI gate — backoffice-api auth surface is bidirectionally separated from
# the four public-side services.
#
# The four sentinel strings (D-BO-3 + D-BO-4 + the public-app issuer/audience
# locked in services/accounts-api/src/server.ts:99-100):
#
#   - 'agentworkspace-backoffice'   — backoffice JWT issuer  (D-BO-3)
#   - 'agentworkspace-operators'    — backoffice JWT audience (D-BO-4)
#   - 'agentworkspace-auth'         — public-app JWT issuer
#   - 'agentworkspace-users'        — public-app JWT audience  (informational
#                                      — not asserted by this gate; see below)
#
# A refactor that accidentally accepts a backoffice-minted token on a
# public-app endpoint (or vice versa) would have to write one of those
# strings into the wrong codebase. This gate fails the build before such
# a refactor lands.
#
# Three forbidden patterns:
#
#   1. 'agentworkspace-backoffice' appears in services/{accounts,agents,
#      workspaces,runtime}-api/src/  → fail
#   2. 'agentworkspace-operators'  appears in services/{accounts,agents,
#      workspaces,runtime}-api/src/  → fail
#   3. 'agentworkspace-auth'       appears in services/backoffice-api/src/  → fail
#
# The public-app audience 'agentworkspace-users' is NOT asserted absent
# from backoffice-api — backoffice may legitimately need to reason about
# end-user tokens it inspects via the cross-DB read surface (P2). The
# issuer string is the one that authenticates a token's MINT side, which
# is what we want to bound.
#
# Static-only — pure grep, no infra.
#
# Spec: docs/specs/BACKOFFICE.md §9 (CI gates inventory) + §16.4 (auth
# separation invariant).
# Dispatch: docs/specs/BACKOFFICE-P1.6-P1.9-DISPATCH.md §2 P1.9.

set -uo pipefail

cd "$(dirname "$0")/../.."

PUBLIC_SVCS=(
  services/accounts-api/src
  services/agents-api/src
  services/workspaces-api/src
  services/runtime-api/src
)
BACKOFFICE_SRC=services/backoffice-api/src

violations=0
report_fail() {
  echo "::error::backoffice-auth-separation: $1"
  violations=$((violations + 1))
}

# ── 1: backoffice issuer must NOT appear in public-side src ──────────────
for dir in "${PUBLIC_SVCS[@]}"; do
  if [ ! -d "$dir" ]; then continue; fi
  hits=$(grep -rln "agentworkspace-backoffice" "$dir" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    while IFS= read -r f; do
      report_fail "backoffice issuer 'agentworkspace-backoffice' leaked into public-side: $f"
    done <<< "$hits"
  fi
done

# ── 2: backoffice audience must NOT appear in public-side src ────────────
for dir in "${PUBLIC_SVCS[@]}"; do
  if [ ! -d "$dir" ]; then continue; fi
  hits=$(grep -rln "agentworkspace-operators" "$dir" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    while IFS= read -r f; do
      report_fail "backoffice audience 'agentworkspace-operators' leaked into public-side: $f"
    done <<< "$hits"
  fi
done

# ── 3: public-app issuer must NOT appear in backoffice-api src ───────────
if [ -d "$BACKOFFICE_SRC" ]; then
  hits=$(grep -rln "agentworkspace-auth" "$BACKOFFICE_SRC" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    while IFS= read -r f; do
      report_fail "public-app issuer 'agentworkspace-auth' leaked into backoffice: $f"
    done <<< "$hits"
  fi
fi

if [ "$violations" -eq 0 ]; then
  echo "✅ backoffice-auth-separation passed (4 sentinels checked across 5 service trees)"
  exit 0
fi
echo "❌ backoffice-auth-separation failed with $violations violation(s)"
exit 1
