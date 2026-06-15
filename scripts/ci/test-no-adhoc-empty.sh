#!/usr/bin/env bash
# scripts/ci/test-no-adhoc-empty.sh — next-UX UI-sanitization gate R3.
# Empty states must use <EmptyState> (icon + message + optional CTA), not bare "No … yet" text.
# Heuristic: a JSX text node "No <Word> … yet|here". ADVISORY by default; GATE_BLOCKING=1 to enforce.
set -uo pipefail
cd "$(dirname "$0")/../.."

ROOT="apps/workspace-web/src/features"
HITS=$(grep -rnE ">[[:space:]]*No [A-Za-z][^<]*(yet|here)[.[:space:]]*<" "$ROOT" --include='*.tsx' 2>/dev/null \
  | grep -vE "EmptyState|\.test\.|//|description=|title=" || true)
N=$(printf '%s\n' "$HITS" | grep -c . || true)

if [ "$N" -gt 0 ]; then
  printf '%s\n' "$HITS"
  echo "test:no-adhoc-empty — $N ad-hoc empty state(s). Use <EmptyState>."
  [ "${GATE_BLOCKING:-0}" = "1" ] && exit 1
  echo "ADVISORY (not blocking yet — set GATE_BLOCKING=1 after the sweep)."
  exit 0
fi
echo "test:no-adhoc-empty — ok (0)."
