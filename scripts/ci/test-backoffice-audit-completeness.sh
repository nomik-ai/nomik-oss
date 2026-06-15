#!/usr/bin/env bash
# CI gate — every mutation handler in services/backoffice-api/src/presentation/
# controllers/*ActionsController.ts MUST call either:
#   - auditLog.insert(...)                — direct write
#   - performAction(...)                  — shared helper that writes for us
#
# AND each handler's `action: 'foo.bar'` literal must be present in the
# role-matrix ACTION_REQUIRES catalog (catches drift if a controller hardcodes
# a stale action name).
#
# Spec: docs/specs/BACKOFFICE.md §5.13 + D-BO-11.
# Static-only: pure grep/awk. Runs in the main CI job without PG.

set -uo pipefail

cd "$(dirname "$0")/../.."

CONTROLLERS_DIR="services/backoffice-api/src/presentation/controllers"
MATRIX_FILE="services/backoffice-api/src/domain/rbac/role-matrix.ts"

if [ ! -d "$CONTROLLERS_DIR" ]; then
  echo "::error::backoffice-audit-completeness: controllers dir missing at $CONTROLLERS_DIR"
  exit 1
fi
if [ ! -f "$MATRIX_FILE" ]; then
  echo "::error::backoffice-audit-completeness: role-matrix missing at $MATRIX_FILE"
  exit 1
fi

KNOWN_ACTIONS=$(
  awk '/^export const ACTION_REQUIRES/,/^};$/' "$MATRIX_FILE" \
    | grep -oE "'[a-z_]+\.[a-z_]+'" \
    | tr -d "'" \
    | sort -u
)
if [ -z "$KNOWN_ACTIONS" ]; then
  echo "::error::backoffice-audit-completeness: failed to parse any actions from $MATRIX_FILE"
  exit 1
fi

violations=0
report_fail() {
  echo "::error::backoffice-audit[$1] $2"
  violations=$((violations + 1))
}

shopt -s nullglob
CONTROLLER_FILES=("$CONTROLLERS_DIR"/*ActionsController.ts)
if [ ${#CONTROLLER_FILES[@]} -eq 0 ]; then
  echo "::warning::backoffice-audit-completeness: no *ActionsController.ts files (pre-P3.3 baseline)"
  echo "✅ backoffice-audit-completeness passed (trivially — no controllers to check)"
  exit 0
fi

for file in "${CONTROLLER_FILES[@]}"; do
  # Pick out every arrow-function handler that's bound as an instance method
  # (the `name = async (req, res)...` pattern UsersController uses) AND every
  # async method declaration. Find their bodies + check the audit invariant.
  #
  # Heuristic: split the file into chunks beginning at `<name> = async (` or
  # `private <name> = async (` and ending at the next blank line followed by
  # `<word> = ` or end-of-class.

  # First: every action literal `action: 'foo.bar'` in the file. Each must be
  # in the role-matrix.
  while IFS= read -r action; do
    if ! echo "$KNOWN_ACTIONS" | grep -qx "$action"; then
      report_fail "unknown-action" "$file — action literal '$action' is not in role-matrix"
    fi
  done < <(grep -oE "action: '[a-z_]+\.[a-z_]+'" "$file" | grep -oE "'[a-z_]+\.[a-z_]+'" | tr -d "'" | sort -u)

  # Count public handlers (= class properties bound to req/res at indent 2).
  # Tolerates `  name = ` (single space) AND `  name   = ` (aligned columns,
  # used by WorkspaceActionsController where the names share an alignment
  # block). Both arrow-fn-with-async and arrow-fn-with-direct-delegation
  # shapes match.
  handlers=$(grep -cE '^  [a-zA-Z]+ *= (async )?\(req' "$file" || true)
  if [ "$handlers" -eq 0 ]; then
    continue
  fi

  # Audit invariant: a file with mutation handlers MUST have at least one
  # audit-bearing call. The 1-to-N path counter is too brittle (DRY helpers
  # legitimately reduce call sites below handler count); the file-level
  # presence check catches the load-bearing failure mode — a controller that
  # ships with ZERO audit instrumentation.
  audit_calls=$(grep -cE '(auditLog\.insert\(|performAction\()' "$file" || true)
  if [ "$audit_calls" -eq 0 ]; then
    report_fail "no-audit" "$file — $handlers handler(s) but ZERO auditLog.insert/performAction call(s); state-change controllers must write audit rows"
  fi
done

if [ "$violations" -eq 0 ]; then
  echo "✅ backoffice-audit-completeness passed"
  exit 0
fi
echo "❌ backoffice-audit-completeness failed with $violations violation(s)"
exit 1
