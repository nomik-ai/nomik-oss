// 🟡 INFRASTRUCTURE LAYER - D4 + D14: per-workspace autonomy dial.
//
// Closes the autonomy-dial "stub" (apps/console-web/src/features/autonomy/api/autonomyClient.ts
// localStorage placeholder) by giving the dial real backend persistence. One row per workspace
// (workspace_id is the PK + FK ON DELETE CASCADE); the posture lives in a single JSONB column
// shaped EXACTLY like the AutonomyPosture type the console-web ships today:
//
//   { money, releases, outbound, code, data, routine }
//   each ∈ { 'suggest' | 'one-click' | 'auto' }
//
// (D4 names the levels "suggest-only → one-click → auto-with-notify"; the UI's
// 'suggest'/'one-click'/'auto' are the runtime shorthand. The vocab is one-to-one.)
//
// Shape is enforced at the application layer (controller validates against the same enum
// the UI uses); JSONB keeps the column flexible for D14 Nomik-tuned additions later
// without a schema change.
//
// RLS: scoped on workspace_id so the FORCEd current_workspace context is the only key —
// a cross-tenant read/write is structurally impossible (mirrors workspace_quotas pattern).
//
// Audit: updated_by_principal_id records WHO last flipped the dial (owner gate at API),
// updated_at the WHEN — feeds the trust-and-governance ledger.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.workspace_autonomy (
      workspace_id UUID PRIMARY KEY
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      posture JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_by_principal_id UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- WS-ISO FORCE RLS: every read/write must match the request's current_workspace.
    -- No cross-tenant leak even for a superuser-equivalent role.
    ALTER TABLE workspace.workspace_autonomy ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workspace_autonomy FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS workspace_autonomy_isolation ON workspace.workspace_autonomy;
    CREATE POLICY workspace_autonomy_isolation ON workspace.workspace_autonomy
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspace_autonomy_isolation ON workspace.workspace_autonomy;
    DROP TABLE IF EXISTS workspace.workspace_autonomy;
  `);
};
