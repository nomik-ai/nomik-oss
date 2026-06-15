// 🟡 INFRASTRUCTURE LAYER — ACTION-APPROVAL-GATE.md P1: the structured approval
// lifecycle record (the queryable, replayable replacement for the free-text NATS
// KV approval).
//
// This is the MUTABLE lifecycle store — one row per held/reviewed consequential
// action, carrying the REPLAYABLE TypedAction so the platform can execute the
// action server-side on approve (D-AG-5). It is distinct from
// workspace.workspace_audit_log (migration 070), which is the append-only
// compliance ledger; the `audit` JSONB column here mirrors the lifecycle events
// for the card, and the P5 surface reads both.
//
// Schema mirrors @nomik/platform/gate ApprovalRecord:
//   id             TEXT PK            ('a-<uuid>' — matches the runtime KV id shape)
//   workspace_id   UUID FK CASCADE    (RLS isolation key)
//   requester_id   TEXT               (the agent principal that raised it)
//   action         JSONB              (TypedAction — replayable kind+args+scope)
//   risk_category  TEXT CHECK         (money|outbound|destructive|access|org|release|data)
//   gate_level     TEXT CHECK         (review|approval|human-only — never 'free')
//   evidence       JSONB              ({ summary, preview? } — what the human decides on)
//   channel_id     TEXT               (where it was raised; the wake routes back)
//   status         TEXT CHECK         (pending|approved|denied|expired|executed|failed)
//   approver_id    TEXT               (who decided)
//   decided_at     TIMESTAMPTZ
//   expires_at     TIMESTAMPTZ        (pending approvals EXPIRE — no infinite wait)
//   result         JSONB              (the held action's execution result)
//   audit          JSONB              (AuditEntry[] — requested/decided/executed)
//   created_at     TIMESTAMPTZ
//
// RLS: ENABLE + FORCE on workspace_id (mirrors workflow 120 / audit_log 070).
// FK ON DELETE CASCADE: approvals are OPERATIONAL records (not the compliance
// ledger), so they're cleaned up with the workspace — the durable compliance
// trail lives in workspace_audit_log, which has no FK and survives erase.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.action_approval (
      id             TEXT PRIMARY KEY,
      workspace_id   UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      requester_id   TEXT NOT NULL,
      action         JSONB NOT NULL,
      risk_category  TEXT NOT NULL CHECK (risk_category IN
                       ('money','outbound','destructive','access','org','release','data')),
      gate_level     TEXT NOT NULL CHECK (gate_level IN ('review','approval','human-only')),
      evidence       JSONB NOT NULL DEFAULT '{}'::jsonb,
      channel_id     TEXT,
      status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                       ('pending','approved','denied','expired','executed','failed')),
      approver_id    TEXT,
      decided_at     TIMESTAMPTZ,
      expires_at     TIMESTAMPTZ NOT NULL,
      result         JSONB,
      audit          JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Pending-listing hot path (the operator inbox + the expiry sweep).
    CREATE INDEX IF NOT EXISTS idx_action_approval_ws_status_created
      ON workspace.action_approval (workspace_id, status, created_at DESC);
    -- Expiry sweep finds due pending rows across the bound workspace.
    CREATE INDEX IF NOT EXISTS idx_action_approval_pending_expiry
      ON workspace.action_approval (expires_at) WHERE status = 'pending';

    ALTER TABLE workspace.action_approval ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.action_approval FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS action_approval_isolation ON workspace.action_approval;
    CREATE POLICY action_approval_isolation ON workspace.action_approval
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    -- Non-superuser rls_tester read/write so the isolation gate can prove
    -- cross-tenant invisibility on this table the same way it does for
    -- workflow / cost_event / workspace_audit_log.
    DO $approval_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.action_approval TO rls_tester';
      END IF;
    END
    $approval_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS action_approval_isolation ON workspace.action_approval;
    DROP TABLE IF EXISTS workspace.action_approval;
  `);
};
