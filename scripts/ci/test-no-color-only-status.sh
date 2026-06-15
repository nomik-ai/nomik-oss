#!/usr/bin/env bash
# scripts/ci/test-no-color-only-status.sh — next-UX UI-sanitization gate R2 (WCAG 1.4.1).
# Status must never be conveyed by colour alone. Heuristic: a <p>/<span> whose only signal is a
# text-destructive/warning/success class. Use <StatusChip> (icon + text + colour) or add sr-only text.
# ADVISORY by default; GATE_BLOCKING=1 to enforce.
set -uo pipefail
cd "$(dirname "$0")/../.."

ROOT="apps/workspace-web/src/features"
# Require a delimiter after the tone class so `text-warning-foreground` (readable text inside a
# toned CONTAINER — the container conveys the state, not the text) isn't flagged. Exclude spans
# that pair the colour with an <Icon> (not colour-alone) or are the required-field marker `>*<`.
HITS=$(grep -rnE "<(p|span)[^>]*text-(destructive|warning|success)[ '\"\`)]" "$ROOT" --include='*.tsx' 2>/dev/null \
  | grep -vE "StatusChip|sr-only|aria-label|<Icon|>\*<|\.test\.|//" || true)
N=$(printf '%s\n' "$HITS" | grep -c . || true)

if [ "$N" -gt 0 ]; then
  printf '%s\n' "$HITS"
  echo "test:no-color-only-status — $N colour-only status site(s). Use <StatusChip> or add sr-only text."
  [ "${GATE_BLOCKING:-0}" = "1" ] && exit 1
  echo "ADVISORY (not blocking yet — set GATE_BLOCKING=1 after the sweep)."
  exit 0
fi
echo "test:no-color-only-status — ok (0)."
