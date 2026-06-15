#!/usr/bin/env bash
# D50 — demote the `agentworkspace` PG role on an existing dev environment.
#
# The initdb script at infra/docker/preview-proxy/init-scripts/01-init-database.sql
# handles fresh clones. Existing dev environments already initialized BEFORE
# D50 will still have the role as SUPERUSER + BYPASSRLS — this script demotes
# them in place. Idempotent.
#
# Decision: D50 (docs/product/PRODUCT-OPEN-QUESTIONS.md).
# Spec:     docs/specs/WS-ISO-identity-tenancy-isolation.md §3 (FORCE RLS).
# Next:    docs/specs/POST-ROUND-2-NEXT.md NEXT-1.

set -euo pipefail

CONTAINER="${POSTGRES_CONTAINER:-agent-v2-postgres}"

if ! docker exec "$CONTAINER" pg_isready -U agentworkspace >/dev/null 2>&1; then
  echo "❌ postgres container $CONTAINER not reachable — start it with 'docker compose up -d postgres' first" >&2
  exit 1
fi

echo "── checking current role attributes ──"
docker exec "$CONTAINER" psql -U agentworkspace -d agentworkspace -tAc \
  "SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'agentworkspace'"

echo "── ALTER ROLE agentworkspace (drop elevated attributes) ──"
docker exec "$CONTAINER" psql -U agentworkspace -d agentworkspace -v ON_ERROR_STOP=1 <<'SQL'
ALTER ROLE agentworkspace NOBYPASSRLS;
ALTER ROLE agentworkspace NOCREATEROLE;
ALTER ROLE agentworkspace NOCREATEDB;
ALTER ROLE agentworkspace NOREPLICATION;
ALTER ROLE agentworkspace NOSUPERUSER;
SQL

echo "── verifying ──"
RESULT=$(docker exec "$CONTAINER" psql -U agentworkspace -d agentworkspace -tAc \
  "SELECT rolsuper || '|' || rolbypassrls || '|' || rolcreaterole || '|' || rolcreatedb FROM pg_roles WHERE rolname = 'agentworkspace'")

case "$RESULT" in
  "f|f|f|f"|"false|false|false|false")
    echo "✅ agentworkspace role is least-privilege (D50 satisfied)"
    echo "   rolsuper=f rolbypassrls=f rolcreaterole=f rolcreatedb=f"
    ;;
  *)
    echo "❌ D50 violation: role still has elevated attributes ($RESULT)" >&2
    echo "   Note: pg17 outputs 'true|false|...' instead of pg15's 't|f|...'."
    echo "   On a postgres image where agentworkspace is the BOOTSTRAP superuser"
    echo "   (POSTGRES_USER=agentworkspace), 'rolsuper' cannot be removed. Use the"
    echo "   non-super sibling 'agentworkspace_app' for runtime queries instead."
    echo "   See docs/qa-reports/post-fix/NEXT-1-pre-qa.md §R1a."
    exit 1
    ;;
esac
