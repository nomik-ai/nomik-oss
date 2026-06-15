// 🟡 INFRASTRUCTURE LAYER — back-fill rls_tester GRANTs across the
// workspace + team tenant tables that shipped without them.
//
// Surfaced by packages/platform/test/grants-hygiene-test.mjs. The earlier
// per-table migrations (knowledge / autonomy / squads / cost / templates /
// invitation / member-context / digest / teams) either pre-dated the
// rls_tester pattern (008/070+ established it) or skipped it entirely.
// Without the GRANT the cross-tenant RLS isolation gate (test:isolation)
// is silently blind to those tables — the role gets "permission denied"
// before RLS even decides allow/deny.
//
// Idempotent: GRANT is replayable; rls_tester check guards against the
// minimal local-bootstrap path where the role doesn't exist.
//
// Same pattern as 110_notification_grants (back-filled the WS8 tables
// with the same root cause).

exports.up = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        -- Teams (migration 002 predates the pattern)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON team.teams TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON team.team_members TO rls_tester';
        -- Squads (014)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_squads TO rls_tester';
        -- Member context model (015)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.member_context_model TO rls_tester';
        -- Autonomy (042)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_autonomy TO rls_tester';
        -- Knowledge (052/053)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.knowledge_item TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.knowledge_promotion TO rls_tester';
        -- Digest run (055)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.digest_run TO rls_tester';
        -- Cost (060/061)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.cost_event TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_cost_cap TO rls_tester';
        -- Invitation tokens (100)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.invitation_tokens TO rls_tester';
        -- Workspace templates (104)
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.templates TO rls_tester';
        -- Defensive idempotent re-grant for tables whose migrations DO have
        -- conditional GRANTs but only fire when rls_tester existed at
        -- migration time. In any environment where rls_tester was created
        -- AFTER the original migration ran (e.g. local dev with manual role
        -- provisioning), the GRANT silently no-op'd. Apply here too — fresh
        -- CI is a no-op (already granted); recovering envs get fixed.
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_audit_log TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.connector_binding TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.automation_rule TO rls_tester';
      END IF;
    END $$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'REVOKE ALL ON team.teams FROM rls_tester';
        EXECUTE 'REVOKE ALL ON team.team_members FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.workspace_squads FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.member_context_model FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.workspace_autonomy FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.knowledge_item FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.knowledge_promotion FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.digest_run FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.cost_event FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.workspace_cost_cap FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.invitation_tokens FROM rls_tester';
        EXECUTE 'REVOKE ALL ON workspace.templates FROM rls_tester';
      END IF;
    END $$;
  `);
};
