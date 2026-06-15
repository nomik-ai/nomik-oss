// 🟡 INFRASTRUCTURE LAYER — next-UX P0 (onboarding prep): proposed-connector persistence.
//
// Backs the P1 auto-propose hero (wireframe 05-onboarding frame 46; MIGRATION-LEDGER P0.2): the
// enrichment step detects likely connectors for the new workspace (from the signup domain's mail
// provider, tech stack, etc.) and proposes them as 1-click confirms. The proposals must be DB-backed
// — not client state — so the propose→confirm flow survives refresh and the day-one surface can show
// "3 proposed, 1 connected". One row per (workspace, connector kind):
//
//   connector_kind — registry kind ('google_workspace', 'stripe', …; registry-validated at the API).
//   detected_via   — provenance of the proposal ('mx-record', 'domain-enrichment', 'template', …).
//   confirmed_at   — NULL until the member confirms; the confirm flow then drives the normal
//                    connector bind (connector_binding stays the source of truth for live bindings).
//
// Tenant table → ENABLE + FORCE RLS on workspace_id (the 054/120 idiom; FORCE so even a future
// owner-role connection is bound) + inline role-guarded rls_tester GRANT (120/198 idiom) so the
// cross-tenant isolation gate can probe it. Reversible; no consumers until the P1 onboarding
// endpoints ship.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.connector_proposal (
      workspace_id   UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      connector_kind TEXT NOT NULL,
      detected_via   TEXT,
      proposed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      confirmed_at   TIMESTAMPTZ,
      PRIMARY KEY (workspace_id, connector_kind)
    );

    ALTER TABLE workspace.connector_proposal ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS connector_proposal_ws_isolation ON workspace.connector_proposal;
    CREATE POLICY connector_proposal_ws_isolation ON workspace.connector_proposal FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );
    ALTER TABLE workspace.connector_proposal FORCE ROW LEVEL SECURITY;

    -- rls_tester GRANT (inline — role-guarded, no-op outside CI/test DBs; 120/198 idiom).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.connector_proposal TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.connector_proposal;
  `);
};
