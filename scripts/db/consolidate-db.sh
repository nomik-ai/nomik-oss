#!/usr/bin/env bash
# WS-ISO (D6) — consolidate every domain into one Postgres database.
#
# Before WS-ISO the platform spread across three databases: agentworkspace_auth
# (auth/workspace/team/identity), agentworkspace_agent (agents), sandbox_service
# (sandboxes/sessions). Row-Level Security + real cross-entity FKs (agents.workspace_id
# -> workspace.workspaces) require everything in ONE database, schema-per-domain.
#
# This is one-time provisioning (like CREATE DATABASE/ROLE in CONTROL-PLANE.md):
# it adds the `agent` and `sandbox` schemas to agentworkspace_auth so the repointed
# agents-api (search_path=agent) and runtime-api (search_path=sandbox) build their
# tables there on the next `scripts/migrate-all.sh`. Idempotent — safe to re-run.
#
# After this + the .env cutover (DATABASE_URL -> agentworkspace_auth, DB_SEARCH_PATH),
# re-seed the mock fleet: `node scripts/seed/seed.mjs`. The pre-consolidation agent
# rows in agentworkspace_agent are throwaway/mock and are NOT copied; the old DBs
# are left intact as a rollback.
set -euo pipefail

CONTAINER="${PG_CONTAINER:-agent-v2-postgres}"
DB="${CONSOLIDATED_DB:-agentworkspace_auth}"
# OWNER is the bootstrap superuser (created by docker-postgres from POSTGRES_USER);
# it owns the schemas/tables and is the only role that can CREATE EXTENSION.
OWNER="${APP_DB_ROLE:-agentworkspace}"
# APP_USER is the non-superuser role every backend service connects as. It owns
# nothing, has explicit grants on each schema, and is subject to FORCEd RLS.
# This is the R2-NEW-1 follow-up: previously every service used the bootstrap
# superuser, which silently bypassed RLS and bled every workspace's data across
# the listing/quota/export paths. Keeping the two roles distinct restores
# FORCE RLS as a real layer.
APP_USER="${APP_RUNTIME_DB_ROLE:-agentworkspace_app}"
APP_USER_PASSWORD="${APP_RUNTIME_DB_PASSWORD:-postgres}"

# The official pgvector/pgvector:pg17 image creates ONE database + ONE superuser
# from POSTGRES_DB / POSTGRES_USER — both named `agentworkspace`. There is no
# `postgres` role, no `agentworkspace_auth` DB until we make them.
# `bootstrap-dev.sh --reset-pg` tears the volume down so this script runs against
# a clean image on the next start. Bootstrap is idempotent so create-if-missing
# is safe to re-run.
SUPERUSER="${PG_SUPERUSER:-agentworkspace}"
BOOTSTRAP_DB="${PG_BOOTSTRAP_DB:-agentworkspace}"

echo "── ensuring database ${DB} exists ──"
docker exec -i "${CONTAINER}" psql -U "${SUPERUSER}" -v ON_ERROR_STOP=1 -d "${BOOTSTRAP_DB}" <<SQL
  SELECT 'CREATE DATABASE ${DB} OWNER ${OWNER}'
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${DB}')\gexec
SQL

echo "── consolidating domains into ${DB} (schemas: agent, sandbox, workspace, auth, identity, billing, team) ──"
# Pre-create EVERY domain schema the GRANT/ALTER DEFAULT PRIVILEGES block below
# references. `agent` and `sandbox` are the ones consolidate-db itself "owns";
# the others (`workspace`, `auth`, `identity`, `billing`, `team`) are normally
# created by each service's first migration, but we need them present BEFORE
# the grant pass — otherwise a fresh-volume bootstrap dies on
# `ERROR: schema "workspace" does not exist`. `IF NOT EXISTS` makes this a
# no-op on re-runs (migrations will leave ownership as set here).
docker exec -i "${CONTAINER}" psql -U "${SUPERUSER}" -v ON_ERROR_STOP=1 -d "${DB}" <<SQL
  CREATE SCHEMA IF NOT EXISTS agent     AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS sandbox   AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS workspace AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS auth      AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS identity  AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS billing   AUTHORIZATION ${OWNER};
  CREATE SCHEMA IF NOT EXISTS team      AUTHORIZATION ${OWNER};
  GRANT USAGE, CREATE ON SCHEMA agent, sandbox, workspace, auth, identity, billing, team TO ${OWNER};
  -- WS6 knowledge_item.embedding requires pgvector. CREATE EXTENSION needs
  -- superuser; the bootstrap user owns this step.
  CREATE EXTENSION IF NOT EXISTS vector;
SQL

echo "── provisioning non-superuser app role ${APP_USER} ──"
docker exec -i "${CONTAINER}" psql -U "${SUPERUSER}" -v ON_ERROR_STOP=1 -d "${DB}" <<SQL
  -- Non-superuser, non-bypassrls. This is the role every service connects as
  -- in DATABASE_URL. Bootstrap-superuser stays available for admin tasks
  -- (extensions, ownership) but is no longer wired into service runtime.
  DO \$\$BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_USER}') THEN
      CREATE ROLE ${APP_USER} WITH NOSUPERUSER NOBYPASSRLS LOGIN PASSWORD '${APP_USER_PASSWORD}';
    ELSE
      ALTER ROLE ${APP_USER} WITH NOSUPERUSER NOBYPASSRLS LOGIN PASSWORD '${APP_USER_PASSWORD}';
    END IF;
  END\$\$;
  GRANT CONNECT ON DATABASE ${DB} TO ${APP_USER};

  -- Schema-level USAGE so the role can resolve names + CREATE (rare: migrations
  -- run as the bootstrap superuser via migrate-all.sh, so the app role doesn't
  -- need DDL on the hot path).
  GRANT USAGE, CREATE ON SCHEMA agent, sandbox, workspace, auth, identity, billing, team TO ${APP_USER};

  -- All existing tables + sequences across every schema. Backfills the role
  -- on a re-run; ALTER DEFAULT PRIVILEGES below covers future migrations.
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA agent, sandbox, workspace, auth, identity, billing, team TO ${APP_USER};
  GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA agent, sandbox, workspace, auth, identity, billing, team TO ${APP_USER};
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA workspace, agent TO ${APP_USER};

  -- Future tables created by migrations are owned by ${OWNER}; without this
  -- block ${APP_USER} would see no rows until a manual GRANT pass.
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA agent    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA sandbox  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA workspace GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES   TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA auth     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA identity GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA agent    GRANT USAGE, SELECT, UPDATE ON SEQUENCES         TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA sandbox  GRANT USAGE, SELECT, UPDATE ON SEQUENCES         TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA workspace GRANT USAGE, SELECT, UPDATE ON SEQUENCES        TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA auth     GRANT USAGE, SELECT, UPDATE ON SEQUENCES         TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA identity GRANT USAGE, SELECT, UPDATE ON SEQUENCES         TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA billing  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA billing  GRANT USAGE, SELECT, UPDATE ON SEQUENCES          TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA team     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES    TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA team     GRANT USAGE, SELECT, UPDATE ON SEQUENCES          TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA workspace GRANT EXECUTE ON FUNCTIONS                       TO ${APP_USER};
  ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA agent     GRANT EXECUTE ON FUNCTIONS                       TO ${APP_USER};
SQL

echo "✅ schemas + non-superuser app role ready in ${DB}"
echo "   services connect as ${APP_USER} (DATABASE_URL in each services/*/.env)."
echo "   next: scripts/migrate-all.sh, then node scripts/seed/seed.mjs"
