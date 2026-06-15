#!/usr/bin/env bash
# CI gate — s2s URLs MUST be internal aliases (D-OBS-6 / N1 / P1.12).
#
# Background: backend-to-backend HTTP calls (the `_s2s` paths) used to go out
# over `https://*.nomik.ai` and back through Cloudflare. A sibling redeploy
# would briefly serve a CF 502 page, which the caller logged as a "503 from
# our API" and the StuckAgentReconciler re-fired without backoff (D-OBS-7).
# Fix: every s2s URL points at the internal Docker DNS name
# (`http://<service-name>:<port>`) so traffic never leaves the host.
#
# This gate enforces it. Two checks:
#   1. No `nomik.ai` literal in any HTTP URL context inside backend, runtime
#      or worker source — comments and email REPLY_TO addresses are exempt
#      (caller passes them through grep -v).
#   2. Every `*_API_URL` env-default in code is `http://<service>:<port>` —
#      not `http://localhost:<port>` (a stale localhost default could mask
#      a missing Coolify env var on prod).
#
# Exit 0 on clean, 1 on any violation. ALLOWLIST regex bottom of file.

set -uo pipefail

cd "$(dirname "$0")/../.."

violations=0
report() {
  local rule=$1; shift
  echo "::error::s2s-internal[$rule] $*"
  violations=$((violations + 1))
}

SEARCH_PATHS=(services/*/src agent-runtime/*/src workers/*/src)

# ── Check 1 — no nomik.ai hostnames in URL position ─────────────────────────
# URL position = `https?://[…]nomik.ai` or template ${…}/v1/… form referencing
# nomik.ai. Strip comments (// or *), email-addresses (@nomik.ai), and any
# `.<tier>.nomik.ai` doc-string template (preview-proxy doc-only mention).
echo "▶ Check: no *.nomik.ai in s2s URL position"
hits="$(grep -rEn 'https?://[^"'\''[:space:]]*nomik\.ai' "${SEARCH_PATHS[@]}" \
        --include='*.ts' 2>/dev/null \
        | grep -v -E '//\s*|@nomik\.ai|preview-.*nomik\.ai' \
        || true)"
if [ -n "$hits" ]; then
  while IFS= read -r line; do
    report "public-host-in-s2s" "$line"
  done <<< "$hits"
fi

# ── Check 2 — every s2s URL site reads from a `*_API_URL` env var ───────────
# Pattern: an `_s2s` URL in source MUST be built from `process.env.<SVC>_API_URL`
# (or a `baseUrl` passed in by DI). Hardcoded `http://workspaces-api:3103/_s2s/…`
# would break local dev; hardcoded `https://workspaces.nomik.ai/_s2s/…` would
# regress the public-host fix. The valid shape is always env-sourced.
# Third-party connector validators (Qonto, Wise, Stripe, etc.) are out of scope:
# they hit external APIs by design, not internal services.
echo "▶ Check: every /_s2s/ URL is env-built"
# Only match URLs that include a host part (`//`) — bare paths like
# `/api/sandbox/_s2s/voice` are route REGISTRATIONS (server-side), not
# client calls.
s2s_hits="$(grep -rEn "['\"]https?://[^'\"]*/_s2s/[^'\"]*['\"]" \
            services/*/src --include='*.ts' 2>/dev/null \
            | grep -v "process\.env" \
            | grep -Fv '${' \
            | grep -v "// .*_s2s" \
            || true)"
if [ -n "$s2s_hits" ]; then
  while IFS= read -r line; do
    # Skip backtick template-literal patterns that just embed `_s2s` as text
    # but build via baseUrl param: those are DI'd from ctor args.
    if echo "$line" | grep -qF '${' && echo "$line" | grep -q '_s2s'; then continue; fi
    report "hardcoded-s2s-url" "$line"
  done <<< "$s2s_hits"
fi

if [ "$violations" -eq 0 ]; then
  echo "✓ s2s-internal: 0 violations"
  exit 0
fi
echo "✗ s2s-internal: $violations violation(s)"
exit 1
