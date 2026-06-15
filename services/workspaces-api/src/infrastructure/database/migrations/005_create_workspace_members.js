// 🟡 INFRASTRUCTURE LAYER - WS-ISO: multi-owner membership (D7).
//
// `workspace.workspace_members(workspace_id, principal_id, role)` is the
// authorization source — multiple owners allowed; the singular workspaces.owner_id
// is kept only as created_by provenance. Lives in the same DB as identity.principals
// + workspace.workspaces, so both refs are real FKs. Backfills the existing owner_id
// as the first `owner` member. accounts-api migrates first (creates + backfills
// identity.principals), so the human principal exists to link here. Additive +
// idempotent.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.workspace_members (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      principal_id UUID NOT NULL REFERENCES identity.principals(id) ON DELETE CASCADE,
      role VARCHAR(20) NOT NULL DEFAULT 'member',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

      CONSTRAINT valid_member_role CHECK (role IN ('owner', 'admin', 'member')),
      CONSTRAINT uniq_workspace_principal UNIQUE (workspace_id, principal_id)
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_members_workspace ON workspace.workspace_members(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_workspace_members_principal ON workspace.workspace_members(principal_id);
    CREATE INDEX IF NOT EXISTS idx_workspace_members_role ON workspace.workspace_members(role);

    INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
    SELECT w.id, p.id, 'owner'
    FROM workspace.workspaces w
    JOIN identity.principals p ON p.user_id = w.owner_id AND p.type = 'human'
    WHERE NOT EXISTS (
      SELECT 1 FROM workspace.workspace_members m
      WHERE m.workspace_id = w.id AND m.principal_id = p.id
    );
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.workspace_members;`);
};
