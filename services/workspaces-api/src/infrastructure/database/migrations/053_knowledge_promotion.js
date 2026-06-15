// 🟡 INFRASTRUCTURE LAYER - WS6: knowledge_promotion (review gate row).
//
// A `memory_promote` insert creates a pending row; `memory_resolve_promotion`
// approves/denies. On approve, the originating knowledge_item is upgraded to
// type=standard (the fleet-binding form). Until WS11's gate engine lands, the
// resolve handler enforces owner-only itself (the `// TODO(WS11)` swap site).
// Workspace-isolated under FORCEd RLS — same pattern as knowledge_item.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.knowledge_promotion (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      learning_id UUID NOT NULL REFERENCES workspace.knowledge_item(id) ON DELETE CASCADE,
      rationale TEXT NOT NULL CHECK (length(rationale) >= 1),
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      proposed_by_principal_id UUID REFERENCES identity.principals(id),
      proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewer_principal_id UUID REFERENCES identity.principals(id),
      resolved_at TIMESTAMPTZ,

      CONSTRAINT valid_promotion_status
        CHECK (status IN ('pending', 'approved', 'denied'))
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_promotion_workspace ON workspace.knowledge_promotion(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_knowledge_promotion_workspace_status ON workspace.knowledge_promotion(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_knowledge_promotion_learning ON workspace.knowledge_promotion(learning_id);

    ALTER TABLE workspace.knowledge_promotion ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.knowledge_promotion FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS knowledge_promotion_select ON workspace.knowledge_promotion;
    CREATE POLICY knowledge_promotion_select ON workspace.knowledge_promotion FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS knowledge_promotion_insert ON workspace.knowledge_promotion;
    CREATE POLICY knowledge_promotion_insert ON workspace.knowledge_promotion FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    DROP POLICY IF EXISTS knowledge_promotion_update ON workspace.knowledge_promotion;
    CREATE POLICY knowledge_promotion_update ON workspace.knowledge_promotion FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.knowledge_promotion;`);
};
