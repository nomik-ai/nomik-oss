// 🟡 INFRASTRUCTURE LAYER - WS11 §4: per-workspace audit log + decisions ledger.
//
// One durable row per consequential workspace action — the "decisions/approvals
// ledger Postgres mirror" called out in WS11-security-governance.md §4 and
// PRODUCT-TRUST-AND-GOVERNANCE.md (audit completeness). Lives alongside the
// runtime KV approvals stream (NATS is the live channel; this is the queryable
// mirror operators read for compliance / GDPR export / incident review).
//
// Schema:
//   id                UUID PK
//   workspace_id      UUID FK (RLS isolation key)
//   principal_id      UUID (the actor — human, agent, or system)
//   primitive         TEXT (e.g. 'member.add', 'autonomy.update', 'vault.grant',
//                          'killswitch.toggle', 'agent.create', 'agent.retire',
//                          'kb.promote', 'gdpr.export', 'gdpr.erase')
//   ctx               JSONB (non-secret structured context: ids, before/after,
//                            target principal, reason). NEVER ciphertext.
//   outcome           TEXT ('ok' | 'denied' | 'error')
//   created_at        TIMESTAMPTZ
//
// RLS: ENABLE + FORCE on workspace_id (mirrors cost_event 060, knowledge_item
// 052, workspace_cost_cap 061). FORCE means even the app's `agentworkspace`
// owner role gets filtered when no context is bound — cross-tenant
// read/write is structurally impossible.
//
// NO FK to workspace.workspaces — the ledger must SURVIVE workspace erase
// (the compliance posture). principal_id is a soft reference (no FK) for the
// same reason (a deleted principal shouldn't cascade-wipe the audit row that
// records what they did). workspace_id stays the RLS isolation key + index.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.workspace_audit_log (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL,
      principal_id  UUID,
      primitive     TEXT NOT NULL,
      ctx           JSONB NOT NULL DEFAULT '{}'::jsonb,
      outcome       TEXT NOT NULL CHECK (outcome IN ('ok','denied','error')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_audit_log_ws_created
      ON workspace.workspace_audit_log (workspace_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workspace_audit_log_ws_primitive
      ON workspace.workspace_audit_log (workspace_id, primitive);
    CREATE INDEX IF NOT EXISTS idx_workspace_audit_log_principal
      ON workspace.workspace_audit_log (principal_id) WHERE principal_id IS NOT NULL;

    ALTER TABLE workspace.workspace_audit_log ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workspace_audit_log FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS workspace_audit_log_isolation ON workspace.workspace_audit_log;
    CREATE POLICY workspace_audit_log_isolation ON workspace.workspace_audit_log
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    -- Grant the non-superuser rls_tester read/write so the platform test can
    -- prove cross-tenant invisibility on this table the same way it does for
    -- cost_event / knowledge_item / notification.
    DO $audit_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_audit_log TO rls_tester';
      END IF;
    END
    $audit_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workspace_audit_log_isolation ON workspace.workspace_audit_log;
    DROP TABLE IF EXISTS workspace.workspace_audit_log;
  `);
};
