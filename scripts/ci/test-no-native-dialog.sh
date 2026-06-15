#!/usr/bin/env bash
# scripts/ci/test-no-native-dialog.sh — next-UX UI-sanitization gate R5.
# Native window.confirm/alert/prompt are unstyled, un-trapped, won't theme — and some guard
# money/destructive actions. Use the app's useConfirm() (AlertDialog) instead.
# ADVISORY by default (reports, exit 0); set GATE_BLOCKING=1 to fail CI once the sweep is clean.
set -uo pipefail
cd "$(dirname "$0")/../.."

ROOT="apps/workspace-web/src"
# Native dialogs take a STRING arg; the app's useConfirm() takes an OBJECT (`confirm({...})`), so
# requiring a quote after the paren on the bare form excludes legitimate useConfirm calls.
HITS=$(grep -rnE "window\.(confirm|alert|prompt)\(|(^|[^.[:alnum:]_])(confirm|alert|prompt)\([\"'\`]" "$ROOT" \
  --include='*.ts' --include='*.tsx' 2>/dev/null \
  | grep -vE "useConfirm|//|\.test\." || true)
N=$(printf '%s\n' "$HITS" | grep -c . || true)

if [ "$N" -gt 0 ]; then
  printf '%s\n' "$HITS"
  echo "test:no-native-dialog — $N native dialog call(s). Migrate to useConfirm()."
  echo "BLOCKING: app-wide native dialogs were eliminated (Lane E) — this is a regression. Use useConfirm()."
  exit 1
fi
echo "test:no-native-dialog — ok (0)."
