#!/usr/bin/env bash
# CI gate — every state-change route under services/backoffice-api/src/
# presentation/routes/*.ts that hits POST/PUT/PATCH/DELETE on an admin path
# (/v1/backoffice/*) MUST mount requireAction(...) referencing an action
# present in the role-matrix.
#
# Spec: docs/specs/BACKOFFICE.md §6.5 + D-BO-11.
#
# Scope at P1.5: only /v1/backoffice/* routes (NOT /v1/auth/* — operator
# auth doesn't need RBAC; any authenticated operator can authenticate).
# When P2+ controllers ship under /v1/backoffice/*, the gate has teeth.
#
# Static-only: pure grep + awk. Runs in the main CI job without PG.

set -uo pipefail

cd "$(dirname "$0")/../.."

ROUTES_DIR="services/backoffice-api/src/presentation/routes"
MATRIX_FILE="services/backoffice-api/src/domain/rbac/role-matrix.ts"

if [ ! -d "$ROUTES_DIR" ]; then
  echo "::error::backoffice-rbac-completeness: routes dir missing at $ROUTES_DIR"
  exit 1
fi
if [ ! -f "$MATRIX_FILE" ]; then
  echo "::error::backoffice-rbac-completeness: role-matrix missing at $MATRIX_FILE"
  exit 1
fi

# Extract every action string from ACTION_REQUIRES in the matrix.
KNOWN_ACTIONS=$(
  awk '/^export const ACTION_REQUIRES/,/^};$/' "$MATRIX_FILE" \
    | grep -oE "'[a-z_]+\.[a-z_]+'" \
    | tr -d "'" \
    | sort -u
)
if [ -z "$KNOWN_ACTIONS" ]; then
  echo "::error::backoffice-rbac-completeness: failed to parse any actions from $MATRIX_FILE"
  exit 1
fi

# Find every backoffice-route file that mounts on /v1/backoffice/*.
# At P1.5 there are none — gate passes trivially. P2+ adds files like
# backofficeUsersRoutes.ts / backofficeWorkspacesRoutes.ts; this loop
# starts having work to do.
violations=0
report_fail() {
  echo "::error::backoffice-rbac[$1] $2"
  violations=$((violations + 1))
}

shopt -s nullglob
ROUTE_FILES=("$ROUTES_DIR"/*.ts)
if [ ${#ROUTE_FILES[@]} -eq 0 ]; then
  echo "::warning::backoffice-rbac-completeness: no route files in $ROUTES_DIR (P1.5 baseline)"
fi

for file in "${ROUTE_FILES[@]}"; do
  # Skip the auth router — operator auth doesn't gate by role (everyone is
  # already past operatorAuth here).
  basename=$(basename "$file")
  if [ "$basename" = "authRoutes.ts" ]; then
    continue
  fi

  # State-change verbs.
  state_lines=$(grep -nE 'router\.(post|put|patch|delete)\(' "$file" || true)
  if [ -z "$state_lines" ]; then
    continue
  fi

  while IFS= read -r line; do
    # Each route line must reference requireAction('foo.bar') OR
    # requireRole('superadmin'). If neither, fail.
    line_no=$(echo "$line" | cut -d: -f1)
    if ! echo "$line" | grep -qE "requireAction\('[a-z_]+\.[a-z_]+'\)|requireRole\('(superadmin|admin|support)'\)"; then
      report_fail "missing-role" "$file:$line_no — state-change route with no requireAction/requireRole"
      continue
    fi

    action=$(echo "$line" | grep -oE "requireAction\('[a-z_]+\.[a-z_]+'\)" | grep -oE "'[a-z_]+\.[a-z_]+'" | tr -d "'")
    if [ -n "$action" ]; then
      if ! echo "$KNOWN_ACTIONS" | grep -qx "$action"; then
        report_fail "unknown-action" "$file:$line_no — action '$action' is not in role-matrix ACTION_REQUIRES"
      fi
    fi
  done <<< "$state_lines"
done

if [ "$violations" -eq 0 ]; then
  echo "✅ backoffice-rbac-completeness passed"
  exit 0
fi
echo "❌ backoffice-rbac-completeness failed with $violations violation(s)"
exit 1
