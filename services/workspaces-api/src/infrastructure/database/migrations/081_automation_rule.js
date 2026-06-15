// 🟡 INFRASTRUCTURE LAYER - WS4 Phase 1: per-workspace automation rules.
//
// One row per `event → condition → action` rule. The trigger engine
// (AutomationRunner) subscribes to NATS `t.<wsId>.events.>` and matches
// `envelope.class` against `trigger_event_class`; matches that also pass
// `condition` (declarative jsonb filter — see types.AutomationConditionSchema)
// emit the configured `action`.
//
// Schema:
//   id                          UUID PK
//   workspace_id                UUID FK (RLS isolation key)
//   name                        TEXT (operator-facing label)
//   trigger_event_class         TEXT (approval|mention|threshold|routine —
//                                     the @nomik/platform/events EventClass)
//   condition                   JSONB (zod-validated at app layer; see types)
//   action                      JSONB (zod-validated; Phase 1 = emit.event)
//   gate_class                  TEXT NULL (money|outbound|destructive|access|
//                                          org|release — WS11 gate marker)
//   enabled                     BOOLEAN (false = soft-disable, rows stay)
//   created_by_principal_id     UUID FK identity.principals
//   created_at                  TIMESTAMPTZ
//
// RLS: ENABLE + FORCE on workspace_id (same isolation as connector_binding 080).
// Cascade on workspace delete.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.automation_rule (
      id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id             UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      name                     TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      trigger_event_class      TEXT NOT NULL CHECK (trigger_event_class IN ('approval','mention','threshold','routine')),
      condition                JSONB NOT NULL DEFAULT '{}'::jsonb,
      action                   JSONB NOT NULL,
      gate_class               TEXT CHECK (gate_class IS NULL OR gate_class IN ('money','outbound','destructive','access','org','release')),
      enabled                  BOOLEAN NOT NULL DEFAULT true,
      created_by_principal_id  UUID NOT NULL REFERENCES identity.principals(id),
      created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_automation_rule_ws_enabled
      ON workspace.automation_rule (workspace_id, enabled);
    CREATE INDEX IF NOT EXISTS idx_automation_rule_ws_class
      ON workspace.automation_rule (workspace_id, trigger_event_class) WHERE enabled = true;

    ALTER TABLE workspace.automation_rule ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.automation_rule FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS automation_rule_isolation ON workspace.automation_rule;
    CREATE POLICY automation_rule_isolation ON workspace.automation_rule
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    DO $ar_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.automation_rule TO rls_tester';
      END IF;
    END
    $ar_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS automation_rule_isolation ON workspace.automation_rule;
    DROP TABLE IF EXISTS workspace.automation_rule;
  `);
};
