// 🟡 INFRASTRUCTURE LAYER — hire_requests table.
//
// Backs the HireRequest aggregate (src/domain/hire/HireRequest.ts). Owns the
// hire lifecycle from MCP `request_agent` → operator approve/deny → agent
// provisioned or visibly blocked. Replaces the implicit state derived from
// joining approval-KV + agent-PG + inbox-text across 4 services.
//
// State enum is maintained in code (src/domain/hire/HireState.ts) — DB only
// stores the text value to avoid every state addition needing a migration.
// CHECK constraint pins the valid set so PG rejects bad writes.
//
// RLS: ENABLE + FORCE so the app role (which is SUPERUSER/BYPASSRLS in dev
// per the D50 roadmap) is still subject to isolation. Per-command policies
// match the sandboxes pattern (migration 006).
//
// Indexes:
//   - (workspace_id, state) for "find stuck hires in this workspace"
//   - UNIQUE (approval_id) for the approval → hire reverse lookup
//
// Idempotent (IF NOT EXISTS + DROP POLICY IF EXISTS).

exports.up = async function (db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS hire_requests (
      id                          TEXT PRIMARY KEY,
      workspace_id                UUID NOT NULL,
      requester_user_id           TEXT NOT NULL,
      requester_display_name      TEXT NOT NULL,
      role                        TEXT NOT NULL,
      expertise                   TEXT[] NOT NULL DEFAULT '{}'::text[],
      approval_id                 TEXT NOT NULL,
      channel_id                  TEXT,
      message_id                  TEXT,
      thread_root_id              TEXT,
      state                       TEXT NOT NULL,
      approver_user_id            TEXT,
      approver_display_name       TEXT,
      deny_reason                 TEXT,
      error_message               TEXT,
      agent_id                    UUID,
      runtime_session_id          UUID,
      created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
      approved_at                 TIMESTAMPTZ,
      denied_at                   TIMESTAMPTZ,
      provisioning_started_at     TIMESTAMPTZ,
      blocked_at                  TIMESTAMPTZ,
      active_at                   TIMESTAMPTZ,
      failed_at                   TIMESTAMPTZ,
      CONSTRAINT hire_requests_state_check CHECK (state IN (
        'REQUESTED','AWAITING_APPROVAL','APPROVED','DENIED',
        'PROVISIONING','BLOCKED_FLEET_DORMANT','ACTIVE','FAILED'
      ))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS hire_requests_approval_id_key
      ON hire_requests (approval_id);

    CREATE INDEX IF NOT EXISTS hire_requests_workspace_state_idx
      ON hire_requests (workspace_id, state);

    CREATE INDEX IF NOT EXISTS hire_requests_workspace_created_idx
      ON hire_requests (workspace_id, created_at DESC);

    ALTER TABLE hire_requests ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS hire_requests_select ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_insert ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_update ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_delete ON hire_requests;

    CREATE POLICY hire_requests_select ON hire_requests FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_insert ON hire_requests FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_update ON hire_requests FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY hire_requests_delete ON hire_requests FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE hire_requests FORCE ROW LEVEL SECURITY;

    -- rls_tester GRANT — the negative-path RLS isolation gate needs table-level
    -- privileges before the FORCE policy gets to decide allow/deny. Without
    -- this the cross-tenant test silently skips this table. See
    -- packages/platform/test/grants-hygiene-test.mjs for the contract.
    DO $hire_grants$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON sandbox.hire_requests TO rls_tester';
      END IF;
    END $hire_grants$;
  `);
};

exports.down = async function (db) {
  await db.query(`
    ALTER TABLE hire_requests NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS hire_requests_select ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_insert ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_update ON hire_requests;
    DROP POLICY IF EXISTS hire_requests_delete ON hire_requests;
    DROP TABLE IF EXISTS hire_requests;
  `);
};
