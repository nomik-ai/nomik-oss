// 🟡 INFRASTRUCTURE LAYER — next-UX P4 (M3): EXTERNAL / BYO agents — the binding (IMPLEMENTATION-PLAN
// §102). A workspace can register an external agent reachable at a user-supplied HTTP endpoint; the
// platform later dispatches work to it. The load-bearing security primitive ships WITH the endpoint:
// the URL is SSRF-validated at BIND-TIME (assertSafeRemoteUrl / the OWASP DNS-pinned guard) before it
// is ever stored, and re-validated at connect-time on dispatch.
//
//   endpoint_url    TEXT  — the external agent's HTTPS endpoint. SSRF-fenced at bind-time.
//   granted_tools   JSONB — the reach allow-list (tool/connector keys). Stored here; ENFORCED at the
//                           connector gate on dispatch (a later slice). Default [] = no reach.
//   status          pending | active | revoked.
//
// 🔒 INVARIANT (P4 gate): there is NO secret / credential / token column BY DESIGN — the platform
// never sends its credentials / NATS / vault to the external endpoint. Any outbound-auth a binding
// needs is a dispatch-slice concern, not stored on this row. (test:external-agent locks this.)
//
// Additive + idempotent + reversible. No backfill. FORCE RLS (records-plane idiom, mig 196).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.external_agent (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      label         TEXT NOT NULL,
      endpoint_url  TEXT NOT NULL,
      granted_tools JSONB NOT NULL DEFAULT '[]',
      status        TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('pending','active','revoked')),
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      revoked_at    TIMESTAMPTZ,
      CONSTRAINT external_agent_tools_is_array CHECK ( jsonb_typeof(granted_tools) = 'array' )
    );

    -- workspace_id-leading index — the RLS predicate rides the leading column.
    CREATE INDEX IF NOT EXISTS idx_external_agent_ws_status ON workspace.external_agent(workspace_id, status);

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (records-plane idiom, mig 196 §6.1).
    ALTER TABLE workspace.external_agent ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.external_agent FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS external_agent_ws_isolation ON workspace.external_agent;
    CREATE POLICY external_agent_ws_isolation ON workspace.external_agent FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- rls_tester needs DML so the db-isolation gate can probe this FORCE-RLS table as a tenant role
    -- (test:grants-hygiene). Role-guarded + idempotent — rls_tester exists only in CI/test DBs.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.external_agent TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.external_agent;`);
};
