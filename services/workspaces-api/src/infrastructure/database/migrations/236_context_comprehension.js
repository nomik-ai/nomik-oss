// 236 — P3: persist thread COMPREHENSION (the frontier read). One row per thread = the durable,
// confirmable, CACHED result of a DeepSeek read: the structured facts (matter/summary/money/deadline/…)
// + provenance (which model). The UNIQUE(workspace_id, thread_id) is the upsert key AND the cache key —
// the frontier tier never re-reads a thread it has already comprehended (the doc's cost hinge).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_comprehension (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id      UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      thread_id         TEXT NOT NULL,                  -- the Gmail thread (the unit comprehended)
      counterpart_email TEXT,                           -- the non-owner correspondent (for the web link)
      comprehension     JSONB NOT NULL,                 -- the structured ThreadComprehension
      status            TEXT NOT NULL DEFAULT 'proposed', -- proposed | confirmed | dismissed (RD2)
      model             TEXT,                           -- which model produced it (provenance)
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (workspace_id, thread_id)                  -- the upsert + cache key
    );
    CREATE INDEX IF NOT EXISTS idx_context_comprehension_ws ON workspace.context_comprehension(workspace_id, updated_at DESC);

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 196/228/229/233/235) ──
    ALTER TABLE workspace.context_comprehension ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_comprehension FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_comprehension_ws_isolation ON workspace.context_comprehension;
    CREATE POLICY context_comprehension_ws_isolation ON workspace.context_comprehension FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── GRANT hygiene — rls_tester probes every FORCE-RLS tenant table (test:grants-hygiene). ──
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_comprehension TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_comprehension;`);
};
