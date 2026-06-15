#!/usr/bin/env bash
# Pre-publish security gate for the OSS export. Run BEFORE publishing.
#   scripts/oss/scan-export.sh <export-dir>   (defaults to ~/nomik-oss)
#
# Checks: (1) gitleaks secret scan, (2) no secret/key files or cloud-only surfaces,
# (3) no legacy/internal domain or infra markers. Exits non-zero on any failure.
set -uo pipefail

DIR="${1:-$HOME/nomik-oss}"
[ -d "$DIR" ] || { echo "FATAL: export dir not found: $DIR" >&2; exit 2; }
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# Prefer the config shipped in the export; else the one next to this script's repo root.
CONFIG="$DIR/.gitleaks.toml"; [ -f "$CONFIG" ] || CONFIG="$SELF_DIR/../../.gitleaks.toml"

fail=0
note() { echo "  $1"; }

echo "[scan] (1/3) gitleaks secret scan…"
if command -v gitleaks >/dev/null 2>&1; then
  if gitleaks dir "$DIR" --no-banner ${CONFIG:+--config "$CONFIG"} >/tmp/scan-gitleaks.log 2>&1; then
    note "✅ no leaks"
  else
    note "❌ leaks found:"; grep -E "Finding|File|Secret|RuleID|leaks found" /tmp/scan-gitleaks.log | head -30 | sed 's/^/     /'; fail=1
  fi
else
  note "⚠️  gitleaks not installed (brew install gitleaks / 8.x) — secret scan SKIPPED"; fail=1
fi

echo "[scan] (2/3) forbidden files + cloud-only surfaces…"
forbidden="$(cd "$DIR" && {
  find . -type f \( -name '*.pem' -o -name '*.key' -o -name '*.seed' -o -name '*.jwt' -o -name '*.creds' -o -name '.env' \) 2>/dev/null
  for p in services/backoffice-api apps/backoffice-web packages/platform/src/ee CLAUDE.md docs/specs/ROADMAP.md \
           services/runtime-api/src/infrastructure/messaging/WorkspaceNatsPool.ts; do
    [ -e "$p" ] && echo "$p"
  done
})"
if [ -n "$forbidden" ]; then note "❌ forbidden present:"; echo "$forbidden" | sed 's/^/     /'; fail=1; else note "✅ none"; fi

echo "[scan] (3/3) legacy/internal markers…"
# Host/domain leaks only (gitleaks catches secret VALUES; env-var NAMES like
# COOLIFY_TOKEN/BACKOFFICE_CF_ACCESS are not leaks and appear in config-parity lists).
MARKERS='agentworkspace\.com|@iner\.io|88\.96\.40\.[0-9]|tail[0-9a-f]+\.ts\.net'
hits="$(cd "$DIR" && grep -rInE "$MARKERS" \
      --include='*.ts' --include='*.tsx' --include='*.mjs' --include='*.cjs' --include='*.md' --include='*.yml' --include='*.yaml' . 2>/dev/null)"
if [ -n "$hits" ]; then note "❌ internal markers found:"; echo "$hits" | head | sed 's/^/     /'; fail=1
else note "✅ none"; fi

echo
[ "$fail" = 0 ] && echo "[scan] ✅ PASS — export is clean to publish" || echo "[scan] ❌ FAIL — resolve the above before publishing"
exit $fail
