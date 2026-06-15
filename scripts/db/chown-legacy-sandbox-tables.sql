-- One-shot data correction: reassign ownership of the three pre-D50 sandbox tables
-- from the legacy `agentworkspace` super role to the demoted app role `agentworkspace_app`.
--
-- WHY: D50 demoted the runtime-api connection role from SUPERUSER+BYPASSRLS to a sibling
-- non-privileged role, but tables created BEFORE the demotion stayed owned by the super
-- role. The first migration that does DDL on one of these tables
-- (`010_sandbox_sessions_workspace_created_idx.js` — CREATE INDEX on sandbox_sessions)
-- fails with `42501: must be owner of table sandbox_sessions`. The runtime-api boot path
-- then aborts the migration runner; previously a dev-mode swallow at server.ts:328 masked
-- this; post-fix-forward the server boot hard-fails instead.
--
-- WHO RUNS THIS: an operator with the super role, exactly once per database, before the
-- next runtime-api boot. Idempotent — re-running after success is a no-op (ALTER TABLE
-- IF EXISTS + OWNER TO is silently safe on already-correct ownership).
--
-- HOW:
--   docker exec -i agent-v2-postgres psql -U agentworkspace -d agentworkspace_auth \
--     < scripts/db/chown-legacy-sandbox-tables.sql
--
-- VERIFY (expected: all three rows show `agentworkspace_app`):
--   SELECT tablename, tableowner FROM pg_tables
--    WHERE schemaname='sandbox' AND tablename IN ('sandbox_sessions','sandboxes','migrations');

ALTER TABLE IF EXISTS sandbox.sandbox_sessions OWNER TO agentworkspace_app;
ALTER TABLE IF EXISTS sandbox.sandboxes        OWNER TO agentworkspace_app;
ALTER TABLE IF EXISTS sandbox.migrations       OWNER TO agentworkspace_app;
