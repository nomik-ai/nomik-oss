// 🟡 INFRASTRUCTURE — Tier 1.1: per-rule-firing execution audit.
//
// When AutomationRunner matches a rule it publishes
// `t.<ws>.automations.<ruleId>.fired` with the rule's `action` body. The new
// ConnectorActionBroker subscribes to that subject and, for actions of
// type='connector.action', invokes the connector handler in-process via the
// shared actionDispatcher helper. Every attempt — success OR refusal —
// writes one row here.
//
// Shape mirrors connector_audit_log but is keyed on (rule_id, fired_at) so
// the Triggers tab + future "automation timeline" surface can answer
// "did rule X actually do anything?" cheaply.
//
// Outcomes mirror the dispatcher's refusal codes verbatim so debugging is a
// direct lookup — no per-outcome translation table.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.automation_execution (
      id BIGSERIAL PRIMARY KEY,
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      rule_id UUID NOT NULL REFERENCES workspace.automation_rule(id) ON DELETE CASCADE,
      binding_id UUID REFERENCES workspace.connector_binding(id) ON DELETE SET NULL,
      kind TEXT,
      action_name TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN (
        'success',
        'binding-not-found',
        'connection-not-active',
        'unknown-connector',
        'unknown-action',
        'invalid-action-input',
        'vault-ref-missing',
        'vault-row-missing',
        'vault-decrypt-failed',
        'external-error',
        'unsupported-action-type',
        'no-active-binding'
      )),
      duration_ms INTEGER NOT NULL,
      error_message TEXT,
      fired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One row per workspace, queried by (workspace, rule) for the rule timeline
    -- and (workspace, fired_at) for the workspace-wide automation feed.
    CREATE INDEX IF NOT EXISTS automation_execution_workspace_rule_idx
      ON workspace.automation_execution (workspace_id, rule_id, fired_at DESC);
    CREATE INDEX IF NOT EXISTS automation_execution_workspace_fired_idx
      ON workspace.automation_execution (workspace_id, fired_at DESC);

    ALTER TABLE workspace.automation_execution ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.automation_execution FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS automation_execution_workspace_isolation ON workspace.automation_execution;
    CREATE POLICY automation_execution_workspace_isolation
      ON workspace.automation_execution
      USING (workspace_id = (current_setting('app.current_workspace', true))::uuid)
      WITH CHECK (workspace_id = (current_setting('app.current_workspace', true))::uuid);

    -- The broker INSERTs from a scoped client; the console SELECTs for the
    -- automation timeline surface (future Tier 3.2 replay-from-execution).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT ON workspace.automation_execution TO agentworkspace_app;
        GRANT USAGE, SELECT ON SEQUENCE workspace.automation_execution_id_seq TO agentworkspace_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT ON workspace.automation_execution TO rls_tester;
        GRANT USAGE, SELECT ON SEQUENCE workspace.automation_execution_id_seq TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.automation_execution;
  `);
};
