// 🟡 INFRASTRUCTURE LAYER - WS3 step 1: workspace_cost_cap.
//
// Per-workspace spend cap (window_kind + limit_usd + soft_pct). The cap drives
// step 4's CapService — at insert-time the cost consumer reads the matching
// cap row, recomputes the rollup, and emits cost.cap.soft / cost.cap.hard
// envelopes (consumed by WS8 notifications + NatsAgentMessagingGateway's
// pauseWorkspaceAgents). V1 scope = workspace-only; per-task/agent/squad
// caps are a follow-up (spec §4 `spend_cap.scope` is the future shape).
//
// Schema:
//   workspace_id  UUID FK PK component
//   window_kind        TEXT  ('day'|'month'|'lifetime')
//   limit_usd     NUMERIC(12,2)
//   soft_pct      INTEGER (default 80)
//   enabled       BOOLEAN (default true; disabled rows preserved for audit)
//   updated_at    TIMESTAMPTZ
//   updated_by_principal_id UUID  (audit — who set this cap)
//
// PK = (workspace_id, window_kind) — one cap per window_kind per workspace.
// RLS + FORCE on workspace_id (mirrors cost_event 060 + autonomy 042).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.workspace_cost_cap (
      workspace_id  UUID NOT NULL
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      window_kind        TEXT NOT NULL CHECK (window_kind IN ('day','month','lifetime')),
      limit_usd     NUMERIC(12,2) NOT NULL CHECK (limit_usd > 0),
      soft_pct      INTEGER NOT NULL DEFAULT 80 CHECK (soft_pct BETWEEN 1 AND 99),
      enabled       BOOLEAN NOT NULL DEFAULT TRUE,
      updated_by_principal_id UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, window_kind)
    );

    ALTER TABLE workspace.workspace_cost_cap ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workspace_cost_cap FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS workspace_cost_cap_isolation ON workspace.workspace_cost_cap;
    CREATE POLICY workspace_cost_cap_isolation ON workspace.workspace_cost_cap
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspace_cost_cap_isolation ON workspace.workspace_cost_cap;
    DROP TABLE IF EXISTS workspace.workspace_cost_cap;
  `);
};
