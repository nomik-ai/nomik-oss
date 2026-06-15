#!/usr/bin/env bash
# scripts/ci/test-no-raw-id-labels.sh — next-UX UI-sanitization gate R1.
# A raw UUID must never render as a display name. Heuristic: `${id.slice(0,8)}` used as a label.
# Genuine id badges (run/session/replay toasts) are allowlisted — they're ids by nature, not names.
# Resolve names through useDirectory() instead. ADVISORY by default; GATE_BLOCKING=1 to enforce.
set -uo pipefail
cd "$(dirname "$0")/../.."

ROOT="apps/workspace-web/src/features"
HITS=$(grep -rnE "\.slice\(0, ?8\)" "$ROOT" --include='*.tsx' 2>/dev/null \
  | grep -vE "toast|runId|run\.id|newRunId|sessionId|session\.sessionId|activeSessionId|Replay|Run started|Switch to session|Terminal \$|\.test\.|//" || true)
N=$(printf '%s\n' "$HITS" | grep -c . || true)

if [ "$N" -gt 0 ]; then
  printf '%s\n' "$HITS"
  echo "test:no-raw-id-labels — $N possible raw-id label(s). Resolve via useDirectory()."
  [ "${GATE_BLOCKING:-0}" = "1" ] && exit 1
  echo "ADVISORY (not blocking yet — set GATE_BLOCKING=1 after the sweep)."
  exit 0
fi
echo "test:no-raw-id-labels — ok (0)."
