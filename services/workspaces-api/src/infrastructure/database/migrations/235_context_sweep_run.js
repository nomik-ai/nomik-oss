// 🟡 INFRASTRUCTURE — B4 Context Genesis: the daily-sweep claim ledger (05c CM4, the living context).
//
// The standing daily sweep re-discovers each workspace's world and diffs it against the persisted
// contexts (born/grows/supersedes/decays). This table is the distributed-dedupe claim: exactly one
// scheduler instance runs the sweep for a given (workspace_id, ymd) — `INSERT … ON CONFLICT DO NOTHING`
// makes a duplicate claim a no-op (same pattern as the digest scheduler's `digest_run`). It also
// records the delta tallies so the living-context feed + ops can see what the last sweep changed.
//
// FORCE-RLS isolates every run row on app.current_workspace (the same tenant fence as the graph).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_sweep_run (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      ymd           DATE NOT NULL,                 -- the UTC day this sweep claims (one run per day)
      ran_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      born          INTEGER NOT NULL DEFAULT 0,
      grown         INTEGER NOT NULL DEFAULT 0,
      superseded    INTEGER NOT NULL DEFAULT 0,
      decayed       INTEGER NOT NULL DEFAULT 0,
      UNIQUE (workspace_id, ymd)                   -- the claim key: ON CONFLICT DO NOTHING
    );
    CREATE INDEX IF NOT EXISTS idx_context_sweep_run_ws ON workspace.context_sweep_run(workspace_id, ymd DESC);

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 196/228/229/233) ──
    ALTER TABLE workspace.context_sweep_run ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_sweep_run FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_sweep_run_ws_isolation ON workspace.context_sweep_run;
    CREATE POLICY context_sweep_run_ws_isolation ON workspace.context_sweep_run FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── GRANT hygiene — rls_tester probes every FORCE-RLS tenant table (test:grants-hygiene). ──
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_sweep_run TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_sweep_run;`);
};
