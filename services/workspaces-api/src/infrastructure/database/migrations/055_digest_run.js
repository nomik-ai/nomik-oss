// 🟡 INFRASTRUCTURE LAYER - WS8 digest run ledger.
//
// One row per (workspace_id, ymd) — the per-day claim a scheduler instance
// makes BEFORE posting the digest. The PRIMARY KEY + ON CONFLICT DO NOTHING
// pattern means only the winning instance posts; the rest no-op. Replaces the
// in-memory Map in DigestScheduler (which broke under multi-instance deploys).
//
// FORCEd RLS for parity with every other workspace.* table — the scheduler
// wraps the claim in runInWorkspace({workspaceId}) so the policy admits it.
// posted_to_channel_id is informational (used by tests + ops) so we can audit
// what got posted where without parsing logs.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.digest_run (
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      ymd DATE NOT NULL,
      posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      posted_to_channel_id TEXT,
      PRIMARY KEY (workspace_id, ymd)
    );

    ALTER TABLE workspace.digest_run ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS digest_run_select ON workspace.digest_run;
    DROP POLICY IF EXISTS digest_run_insert ON workspace.digest_run;
    DROP POLICY IF EXISTS digest_run_update ON workspace.digest_run;
    DROP POLICY IF EXISTS digest_run_delete ON workspace.digest_run;
    CREATE POLICY digest_run_select ON workspace.digest_run FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY digest_run_insert ON workspace.digest_run FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY digest_run_update ON workspace.digest_run FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY digest_run_delete ON workspace.digest_run FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.digest_run FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.digest_run;`);
};
