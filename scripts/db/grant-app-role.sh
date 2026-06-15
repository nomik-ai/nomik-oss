#!/usr/bin/env bash
# D50 — grant the non-super `agentworkspace_app` role exactly the privileges
# request-path queries need on every schema in `agentworkspace_auth`.
#
# Architecture (Option B/C from docs/qa-reports/post-fix/NEXT-1-pre-qa.md):
#   - `agentworkspace` stays the bootstrap superuser (postgres protects it).
#     Used for migrations + admin tasks only.
#   - `agentworkspace_app` is the LEAST-PRIVILEGE runtime connection
#     (NOSUPERUSER NOBYPASSRLS), so FORCEd RLS actually applies at the SQL
#     layer. Services connect via APP-side .env DATABASE_URL.
#
# Idempotent — re-running re-issues the same GRANTs (no-op for the catalog).
# Decision: D50 (docs/product/PRODUCT-OPEN-QUESTIONS.md).
# Spec:     docs/specs/WS-ISO-identity-tenancy-isolation.md §3 (FORCE RLS).
# Next:    docs/specs/POST-ROUND-2-NEXT.md NEXT-1 R1a.

set -euo pipefail

CONTAINER="${POSTGRES_CONTAINER:-agent-v2-postgres}"
APP_DB="${APP_DB:-agentworkspace_auth}"
APP_ROLE="${APP_ROLE:-agentworkspace_app}"
BOOT_ROLE="${BOOT_ROLE:-agentworkspace}"   # owner of every schema/table (migrations run as this)

if ! docker exec "$CONTAINER" pg_isready -U "$BOOT_ROLE" >/dev/null 2>&1; then
  echo "❌ postgres container $CONTAINER not reachable" >&2
  exit 1
fi

echo "── verifying $APP_ROLE exists ──"
if ! docker exec "$CONTAINER" psql -U "$BOOT_ROLE" -d "$APP_DB" -tAc \
  "SELECT 1 FROM pg_roles WHERE rolname = '$APP_ROLE'" | grep -q 1; then
  echo "❌ role $APP_ROLE does not exist — run scripts/bootstrap-dev.sh first" >&2
  exit 1
fi

echo "── enumerating schemas in $APP_DB ──"
SCHEMAS=$(docker exec "$CONTAINER" psql -U "$BOOT_ROLE" -d "$APP_DB" -tAc \
  "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('information_schema') ORDER BY nspname")
echo "$SCHEMAS" | sed 's/^/   /'

echo "── granting USAGE + DML + sequences + functions ──"
for SCHEMA in $SCHEMAS; do
  docker exec "$CONTAINER" psql -U "$BOOT_ROLE" -d "$APP_DB" -v ON_ERROR_STOP=1 <<SQL
GRANT USAGE ON SCHEMA "$SCHEMA" TO $APP_ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "$SCHEMA" TO $APP_ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "$SCHEMA" TO $APP_ROLE;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "$SCHEMA" TO $APP_ROLE;

-- Future tables created by migrations (run as $BOOT_ROLE) auto-grant.
ALTER DEFAULT PRIVILEGES FOR USER $BOOT_ROLE IN SCHEMA "$SCHEMA"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO $APP_ROLE;
ALTER DEFAULT PRIVILEGES FOR USER $BOOT_ROLE IN SCHEMA "$SCHEMA"
  GRANT USAGE, SELECT ON SEQUENCES TO $APP_ROLE;
ALTER DEFAULT PRIVILEGES FOR USER $BOOT_ROLE IN SCHEMA "$SCHEMA"
  GRANT EXECUTE ON FUNCTIONS TO $APP_ROLE;
SQL
done

echo "── verifying $APP_ROLE has table grants ──"
GRANT_COUNT=$(docker exec "$CONTAINER" psql -U "$BOOT_ROLE" -d "$APP_DB" -tAc \
  "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = '$APP_ROLE'")
echo "   $APP_ROLE has $GRANT_COUNT table-grant rows"

echo "── verifying role least-privilege attributes ──"
RESULT=$(docker exec "$CONTAINER" psql -U "$BOOT_ROLE" -d "$APP_DB" -tAc \
  "SELECT rolsuper || '|' || rolbypassrls || '|' || rolcreaterole || '|' || rolcreatedb FROM pg_roles WHERE rolname='$APP_ROLE'")
case "$RESULT" in
  "f|f|f|f"|"false|false|false|false")
    echo "✅ $APP_ROLE is least-privilege (D50 satisfied)"
    ;;
  *)
    echo "❌ D50 violation on $APP_ROLE: $RESULT" >&2
    exit 1
    ;;
esac

echo
echo "✅ $APP_ROLE provisioned and least-privilege on $APP_DB."
echo "   Services connect via DATABASE_URL=postgresql://$APP_ROLE:<pw>@localhost:15432/$APP_DB"
