// 🟡 INFRASTRUCTURE LAYER - WS7 P2: workspace_squads — squads as data.
//
// Closes the WS-DECISIONS-LOG note: "Squads — per-workspace table.
// `workspace_squads` table in `workspaces-api` (cross-WS owner: workspaces-api,
// not agents-api). `agents.squad_id` is a real FK (same DB post-WS-ISO
// consolidation, not an app-link)." Per WS7 §4.
//
// Why workspaces-api owns it (not agents-api): the squad is a workspace
// CONCEPT — operators arrange the people + the agents that work together,
// and that arrangement persists across an agent's lifecycle. Agents come
// and go; the Platform squad stays.
//
// FORCEd RLS keyed on app.current_workspace — same pattern as
// workspace_members + vault_secrets. Every CRUD endpoint in workspaces-api
// runs under workspaceContext(db) so the GUC is set and the policies admit
// only the active workspace's rows.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.workspace_squads (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      name         VARCHAR(64) NOT NULL,
      description  TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT valid_squad_name CHECK (length(name) >= 1 AND length(name) <= 64),
      CONSTRAINT uniq_squad_workspace_name UNIQUE (workspace_id, name)
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_squads_workspace
      ON workspace.workspace_squads(workspace_id);

    ALTER TABLE workspace.workspace_squads ENABLE ROW LEVEL SECURITY;

    -- Per-command policies mirror workspace.vault_secrets + workspace_members.
    -- Reads + writes scoped to current_workspace; FORCE applies even to the
    -- table owner so a forgotten workspaceContext() call fails closed.
    CREATE POLICY workspace_squads_select ON workspace.workspace_squads FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspace_squads_insert ON workspace.workspace_squads FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspace_squads_update ON workspace.workspace_squads FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY workspace_squads_delete ON workspace.workspace_squads FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.workspace_squads FORCE ROW LEVEL SECURITY;

    -- Trigger to keep updated_at fresh on PUTs.
    CREATE OR REPLACE FUNCTION workspace.touch_workspace_squads_updated_at()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

    DROP TRIGGER IF EXISTS trg_workspace_squads_touch ON workspace.workspace_squads;
    CREATE TRIGGER trg_workspace_squads_touch
      BEFORE UPDATE ON workspace.workspace_squads
      FOR EACH ROW EXECUTE FUNCTION workspace.touch_workspace_squads_updated_at();
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS trg_workspace_squads_touch ON workspace.workspace_squads;
    DROP FUNCTION IF EXISTS workspace.touch_workspace_squads_updated_at();
    DROP TABLE IF EXISTS workspace.workspace_squads;
  `);
};
