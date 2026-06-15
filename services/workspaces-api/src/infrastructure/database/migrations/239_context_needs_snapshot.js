// 239 — the needs-you READ-CACHE: the ranked "what needs you" list + the money rollup (owed / paid /
// subscriptions), denormalized once per sweep so the cockpit (and the app) load the valuable result
// INSTANTLY on open — instead of re-running the slow live comprehension pass each time. It's a cache, not
// the source of truth: refreshed every sweep, and the "re-read" button still does a fresh live pass. One
// row per workspace; FORCE-RLS.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_needs_snapshot (
      workspace_id UUID PRIMARY KEY REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      snapshot     JSONB NOT NULL,                  -- { needsYou, waitingOnThem, money, comprehended, ts }
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE workspace.context_needs_snapshot ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_needs_snapshot FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_needs_snapshot_ws_isolation ON workspace.context_needs_snapshot;
    CREATE POLICY context_needs_snapshot_ws_isolation ON workspace.context_needs_snapshot FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_needs_snapshot TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_needs_snapshot;`);
};
