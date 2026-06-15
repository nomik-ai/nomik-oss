// 🟡 INFRASTRUCTURE LAYER — WS-WORKFLOWS Phase P0: event-driven trigger ingress.
//
// Closes the §2.A/B gap: a {trigger_kind:'webhook'|'internal'} workflow was
// persisted but NOTHING ever fired it (the inbound webhook published an event,
// no consumer routed it to WorkflowRunner). Two tables make event ingress
// first-class + exactly-once:
//
//   workspace.workflow_trigger     A denormalized, indexed map of "which
//                                  workflow fires on which event/webhook" so
//                                  WorkflowEventTrigger does ONE indexed lookup
//                                  per inbound event instead of scanning every
//                                  workflow. `schedule` stays on
//                                  workflow.next_run_at (mig 172) — this table
//                                  is webhook|internal only.
//   workspace.workflow_run_idem    At-most-one-run-per-external-event. The
//                                  ingress INSERTs (workspace_id, idem_key)
//                                  ON CONFLICT DO NOTHING — a duplicate webhook
//                                  delivery (or replayed event envelope) maps
//                                  to the SAME run instead of double-firing a
//                                  money-moving workflow. run_id is a plain
//                                  TEXT pointer (NOT an FK) so the idem row can
//                                  be inserted as the lock BEFORE the run row
//                                  exists, in one transaction.
//
// Schema decisions enforced here:
//   webhook_token UNIQUE is GLOBAL (not per-workspace) — it is the public URL
//     path segment at /v1/hooks/wf/:token, looked up WITHOUT a workspace in
//     hand, so the token→workspace binding is what keeps a forged request inside
//     its tenant (never trust a workspaceId in the body — the oauthRefresh.ts
//     lesson). 32-byte random, not the workflow id.
//   webhook_secret_ciphertext TEXT — vault-encrypted HMAC secret (decryptSecret
//     takes a string wire, same as connector_binding credentials).
//   D50 / WS-ISO: FORCE RLS on both, predicate keyed on
//     current_setting('app.current_workspace', true) — same pattern as
//     workflow (120) / automation_rule (081). rls_tester GRANTs inline (110/111).
//
// Cascade on workspace delete — triggers + idem rows die with their workspace.

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.workflow_trigger ───────────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.workflow_trigger (
      id                          TEXT PRIMARY KEY,                            -- 'wft_<16hex>'
      workspace_id                UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      workflow_id                 TEXT NOT NULL REFERENCES workspace.workflow(id) ON DELETE CASCADE,
      kind                        TEXT NOT NULL CHECK (kind IN ('webhook','internal')),
      match_source                TEXT,                                        -- 'stripe.invoice_payment_failed' | NATS subject/type
      match_filter                JSONB,                                       -- { payloadEquals?, payloadGte? } — same shape as TriggerConfig.filter
      webhook_token               TEXT UNIQUE,                                 -- public URL path segment (NULL for internal)
      webhook_secret_ciphertext   TEXT,                                        -- vault-encrypted HMAC secret (NULL for internal)
      enabled                     BOOLEAN NOT NULL DEFAULT true,
      created_by                  TEXT,                                        -- userId or agentId (author of the trigger)
      created_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One indexed lookup per inbound event: (workspace, kind, source) over the
    -- enabled set. The event consumer never scans all workflows.
    CREATE INDEX IF NOT EXISTS idx_wft_ws_source
      ON workspace.workflow_trigger (workspace_id, kind, match_source) WHERE enabled;
    -- Triggers for a given workflow (cascade reads, editor surface).
    CREATE INDEX IF NOT EXISTS idx_wft_workflow
      ON workspace.workflow_trigger (workflow_id);

    -- ── workspace.workflow_run_idem ──────────────────────────────────────
    -- run_id is a deliberate non-FK TEXT pointer: the idem row is INSERTed as
    -- the lock BEFORE the run row exists (one transaction, idem-wins-then-create),
    -- so a real FK would deadlock the chicken-and-egg. workspace_id FK gives the
    -- cascade-on-delete we need; runs are append-only audit rows, never deleted
    -- individually.
    CREATE TABLE IF NOT EXISTS workspace.workflow_run_idem (
      workspace_id    UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      idem_key        TEXT NOT NULL,                                           -- webhook delivery id / event envelope id
      run_id          TEXT NOT NULL,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, idem_key)
    );

    -- ── RLS — FORCE on both (D50: app role is NOSUPERUSER NOBYPASSRLS) ─────
    ALTER TABLE workspace.workflow_trigger    ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_trigger    FORCE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_run_idem   ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_run_idem   FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS workflow_trigger_isolation ON workspace.workflow_trigger;
    CREATE POLICY workflow_trigger_isolation ON workspace.workflow_trigger
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS workflow_run_idem_isolation ON workspace.workflow_run_idem;
    CREATE POLICY workflow_run_idem_isolation ON workspace.workflow_run_idem
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    -- ── rls_tester GRANTs (inline — no separate back-fill, see 110/111/120) ─
    DO $wft_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow_trigger   TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow_run_idem  TO rls_tester';
      END IF;
    END
    $wft_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workflow_run_idem_isolation ON workspace.workflow_run_idem;
    DROP POLICY IF EXISTS workflow_trigger_isolation  ON workspace.workflow_trigger;
    DROP TABLE IF EXISTS workspace.workflow_run_idem;
    DROP TABLE IF EXISTS workspace.workflow_trigger;
  `);
};
