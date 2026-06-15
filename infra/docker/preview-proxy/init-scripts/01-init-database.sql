-- D50 — provision the least-privilege APP role at fresh-volume initdb.
--
-- The pgvector/pgvector:pg17 image creates `agentworkspace` as the bootstrap
-- superuser (because POSTGRES_USER=agentworkspace in docker-compose.yml). Per
-- postgres protection rules, that bootstrap superuser CANNOT lose SUPERUSER —
-- not even via a sibling superuser. See docs/qa-reports/post-fix/NEXT-1-pre-qa.md
-- §R1a for the discovery.
--
-- The fix is architectural: keep `agentworkspace` as the bootstrap super for
-- migrations + admin tasks, and provision a sibling `agentworkspace_app` role
-- (NOSUPERUSER NOBYPASSRLS) that every service uses at runtime. With that role,
-- FORCEd ROW LEVEL SECURITY policies are actually effective at the SQL layer.
--
-- This file runs once during initdb (as the bootstrap `agentworkspace` super)
-- and:
--   1. Installs extensions migrations depend on (need superuser).
--   2. Tightens the bootstrap super by dropping the elevated attributes that
--      CAN be removed (bypassrls / createrole / createdb / replication).
--      SUPERUSER itself cannot be removed by postgres design.
--   3. Creates the runtime APP role `agentworkspace_app` (NOSUPERUSER
--      NOBYPASSRLS NOCREATEROLE NOCREATEDB), with LOGIN, password 'postgres'
--      (the dev-default; production must override via secret).
--   4. Grants USAGE on every schema + DML/sequence/function privileges so
--      services can actually do their work.
--   5. Sets ALTER DEFAULT PRIVILEGES so future tables created by migrations
--      (which run as the bootstrap super) are auto-granted to the APP role.
--
-- Decision: D50 (docs/product/PRODUCT-OPEN-QUESTIONS.md).
-- Spec:     docs/specs/WS-ISO-identity-tenancy-isolation.md §3 (FORCE RLS).
-- Reports:  docs/qa-reports/api/agents-api.md NEW-1,
--           docs/qa-reports/frontend/cross-app-integration.md R2-NEW-1.
-- Next:    docs/specs/POST-ROUND-2-NEXT.md NEXT-1 R1a.
-- Pre-QA:  docs/qa-reports/post-fix/NEXT-1-pre-qa.md.
--
-- Idempotent: re-running is a no-op (CREATE EXTENSION IF NOT EXISTS;
-- CREATE ROLE wrapped in DO; ALTER ROLE to same state; GRANT same privileges).

-- 1. Extensions — vector for WS6 knowledge embeddings, pg_stat_statements
--    for the docker-compose.yml `shared_preload_libraries` directive.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

-- 2. Tighten the bootstrap super on the attributes that CAN be removed.
--    SUPERUSER stays (postgres won't let it go; see file header).
ALTER ROLE agentworkspace NOBYPASSRLS;
ALTER ROLE agentworkspace NOCREATEROLE;
ALTER ROLE agentworkspace NOCREATEDB;
ALTER ROLE agentworkspace NOREPLICATION;

-- 3. Create the runtime APP role.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
    CREATE ROLE agentworkspace_app LOGIN PASSWORD 'postgres'
      NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
  ELSE
    ALTER ROLE agentworkspace_app NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
END $$;

-- 4. Self-check — the APP role must NOT have any elevated attributes.
DO $$
DECLARE
  bad_attrs TEXT;
BEGIN
  SELECT string_agg(attr, ', ') INTO bad_attrs FROM (
    SELECT 'rolsuper'      AS attr FROM pg_roles WHERE rolname = 'agentworkspace_app' AND rolsuper      = true
    UNION ALL
    SELECT 'rolbypassrls'  AS attr FROM pg_roles WHERE rolname = 'agentworkspace_app' AND rolbypassrls  = true
    UNION ALL
    SELECT 'rolcreaterole' AS attr FROM pg_roles WHERE rolname = 'agentworkspace_app' AND rolcreaterole = true
    UNION ALL
    SELECT 'rolcreatedb'   AS attr FROM pg_roles WHERE rolname = 'agentworkspace_app' AND rolcreatedb   = true
  ) x;
  IF bad_attrs IS NOT NULL THEN
    RAISE EXCEPTION 'D50 violation: agentworkspace_app has elevated attributes: %', bad_attrs;
  END IF;
END $$;

-- 5. Schema-level GRANTs land in scripts/grant-app-role.sh (called by
--    bootstrap-dev.sh) because they need to enumerate schemas created by
--    the per-service migrations. On a fresh initdb the migrations haven't
--    run yet, so there are no schemas/tables to grant on here.
