#!/usr/bin/env bash
# CI gate — verifies the backoffice PG role grants actually enforce what the
# spec says (D-BO-14 + D-BO-16). Runtime check: connects as each role, tries
# operations that MUST succeed and operations that MUST fail.
#
# Spec: docs/specs/BACKOFFICE.md §9 (CI gates).
#
# Requires PG up at localhost:15432 with backoffice provisioned (i.e. after
# ./scripts/bootstrap-dev.sh or ./scripts/full-reset.sh --yes). Skips with a
# clear message if PG isn't reachable.
#
# Exit 0 on clean, 1 on any violation.

set -uo pipefail

violations=0
report_fail() {
  echo "::error::backoffice-db-grants[$1] $2"
  violations=$((violations + 1))
}
report_ok() {
  echo "   ✓ $1"
}

# Probe — bail early with a clear message rather than dozens of psql errors.
if ! docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
  echo "⚠️  PG not reachable at agent-v2-postgres. Run ./scripts/bootstrap-dev.sh first."
  echo "    Skipping this gate (exit 0). In CI, ensure infra is up before this step."
  exit 0
fi

# Confirm the roles + DB are provisioned. If they're not, the spec's P0c
# hookup never ran — fail loudly.
if ! docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc \
    "SELECT 1 FROM pg_database WHERE datname='agentworkspace_backoffice'" \
    | grep -q 1; then
  report_fail "infra" "DB agentworkspace_backoffice does not exist — run scripts/backoffice/provision.sh"
fi
for role in backoffice_app backoffice_reader; do
  if ! docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc \
      "SELECT 1 FROM pg_roles WHERE rolname='$role'" | grep -q 1; then
    report_fail "infra" "role $role does not exist — run scripts/backoffice/provision.sh"
  fi
done

if [ $violations -gt 0 ]; then
  echo ""
  echo "❌ backoffice-db-grants gate failed at infra check (above)."
  exit 1
fi

# Helper — runs psql as the given role+db, expects the query to FAIL (any
# error is OK; we just check the exit code is non-zero). Used for "this op
# must not succeed" cases.
expect_fail() {
  local role="$1" db="$2" label="$3" sql="$4"
  if PGPASSWORD=postgres docker exec agent-v2-postgres psql -U "$role" -d "$db" \
      -v ON_ERROR_STOP=1 -c "$sql" >/dev/null 2>&1; then
    report_fail "$role" "$label SHOULD have failed but succeeded — grant is too wide"
  else
    report_ok "$role: $label — correctly denied"
  fi
}

expect_ok() {
  local role="$1" db="$2" label="$3" sql="$4"
  if PGPASSWORD=postgres docker exec agent-v2-postgres psql -U "$role" -d "$db" \
      -v ON_ERROR_STOP=1 -c "$sql" >/dev/null 2>&1; then
    report_ok "$role: $label — correctly allowed"
  else
    report_fail "$role" "$label SHOULD have succeeded but failed — grant is too narrow"
  fi
}

echo ""
echo "→ backoffice_reader — SELECT on tenant schemas should SUCCEED"
expect_ok backoffice_reader agentworkspace_auth "SELECT auth.users"       "SELECT 1 FROM auth.users LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT workspace.workspaces" "SELECT 1 FROM workspace.workspaces LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT identity.principals"  "SELECT 1 FROM identity.principals LIMIT 1"
# BACKOFFICE-360 W0 added billing + team (and the org/billing read surfaces
# depend on them) — the gate must catch a future grant regression.
expect_ok backoffice_reader agentworkspace_auth "SELECT billing.plan"     "SELECT 1 FROM billing.plan LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT billing.org_subscription" "SELECT 1 FROM billing.org_subscription LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT team.teams"       "SELECT 1 FROM team.teams LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT agent.agents"     "SELECT 1 FROM agent.agents LIMIT 1"
expect_ok backoffice_reader agentworkspace_auth "SELECT sandbox.sandboxes" "SELECT 1 FROM sandbox.sandboxes LIMIT 1"

echo ""
echo "→ backoffice_reader — WRITE on tenant schemas should FAIL (D-BO-14)"
expect_fail backoffice_reader agentworkspace_auth "INSERT auth.users"     "INSERT INTO auth.users (email, display_name) VALUES ('grant-test@example.com', 'grant-test')"
expect_fail backoffice_reader agentworkspace_auth "UPDATE auth.users"     "UPDATE auth.users SET display_name='x' WHERE email='nonexistent@example.com'"
expect_fail backoffice_reader agentworkspace_auth "DELETE auth.users"     "DELETE FROM auth.users WHERE email='nonexistent@example.com'"

echo ""
echo "→ backoffice_app — INSERT on backoffice.audit_log should SUCCEED"
expect_ok backoffice_app agentworkspace_backoffice "INSERT backoffice.audit_log" \
  "INSERT INTO backoffice.audit_log (action, target_kind, target_id, ip_address, user_agent, request_id, outcome) VALUES ('grant_test.probe', 'probe', 'probe', '127.0.0.1', 'gate', 'gate-test', 'ok')"

echo ""
echo "→ backoffice_app — UPDATE/DELETE on backoffice.audit_log should FAIL (D-BO-16 append-only)"
expect_fail backoffice_app agentworkspace_backoffice "UPDATE backoffice.audit_log" \
  "UPDATE backoffice.audit_log SET reason='tampered' WHERE action='grant_test.probe'"
expect_fail backoffice_app agentworkspace_backoffice "DELETE backoffice.audit_log" \
  "DELETE FROM backoffice.audit_log WHERE action='grant_test.probe'"

echo ""
if [ $violations -eq 0 ]; then
  echo "✅ backoffice-db-grants gate passed"
  exit 0
else
  echo "❌ backoffice-db-grants gate failed with $violations violation(s)"
  exit 1
fi
