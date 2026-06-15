// 🟡 INFRASTRUCTURE — C0 Context Model: Context as a first-class partition (CONTEXT-MODEL §3.1, DC2).
//
// The named-graph partition. One person's world is split into many **Contexts**
// (personal · household · venture · engagement · role) instead of a binary
// `bucket` ('business'|'personal'|'both'). Two tables:
//   • workspace.context          — the first-class Context node (the named graph).
//   • workspace.record_contexts  — the multi-valued membership join (= contexts[]).
//
// Invariants this migration lands (the C0 floors):
//   • DC1 — owned by the human: `owner_principal_id` on every context.
//   • DC2 — multi-membership is first-class: a record (the accountant in {Nomik, INKA})
//     can hold N membership rows; "pro vs perso" is the degenerate 2-context case.
//   • RD2 — auto-proposed, owner-confirmed: `status` starts 'proposed'.
//   • §6  — bi-temporal lifecycle: dormant ≠ deleted. `status` + valid_from/valid_to;
//     a venture you leave goes 'dormant' then 'archived', history retained.
//   • Isolation — FORCE-RLS on app.current_workspace, the SAME tenant fence as the
//     records plane (mig 196). Contexts within a person are fenced one level deeper
//     by sensitivity tiers + ContextGrants (F5/F6, landed in later slices).
//
// Additive only — there is no DB `bucket` column to drop (it lived in the POC's context
// object); this supersedes that binary model with first-class nodes + the join.

exports.up = async function (pool) {
  return pool.query(`
    -- ── 3.1 context — the first-class partition (one named graph per world) ──
    CREATE TABLE IF NOT EXISTS workspace.context (
      id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      owner_principal_id  UUID,                       -- DC1: the human who owns this world
      kind                TEXT NOT NULL CHECK (kind IN ('personal','household','venture','engagement','role')),
      label               TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'proposed'
                            CHECK (status IN ('proposed','active','dormant','archived')),  -- RD2: proposed → confirmed
      sensitivity_default TEXT NOT NULL DEFAULT 'normal'
                            CHECK (sensitivity_default IN ('normal','financial','personal','sensitive')),
      confidence          NUMERIC,                    -- 0..1 discovery confidence (NULL = owner-declared)
      workspace_ref       UUID,                       -- RD3: set if this context also projects into a Team/Org workspace
      merged_into         UUID REFERENCES workspace.context(id) ON DELETE SET NULL,  -- merge bookkeeping: archived source → survivor
      discovery           JSONB NOT NULL DEFAULT '{}',-- provenance of the auto-discovery (members · domains · signals)
      valid_from          TIMESTAMPTZ NOT NULL DEFAULT now(),   -- bi-temporal lifecycle (§6)
      valid_to            TIMESTAMPTZ,                            -- set on dormant/archived close
      created_by_principal_id UUID,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One LIVE context per (workspace, label), case-insensitive. Archived contexts
    -- (merged-away / forgotten) are excluded so a label is reusable after a merge.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_context_ws_label_live
      ON workspace.context (workspace_id, lower(label))
      WHERE status <> 'archived';

    -- ── 3.3 record_contexts — the multi-valued membership (= contexts[] on records) ──
    -- The accountant who serves {Nomik, INKA} is ONE record with two rows here. This
    -- is the surface every projection (F3/F4) reads to clamp awareness per context.
    CREATE TABLE IF NOT EXISTS workspace.record_contexts (
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      record_id     UUID NOT NULL REFERENCES workspace.record(id) ON DELETE CASCADE,
      context_id    UUID NOT NULL REFERENCES workspace.context(id) ON DELETE CASCADE,
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (record_id, context_id)
    );

    -- ── Indexes — workspace_id-leading (the RLS predicate rides the leading col) ──
    CREATE INDEX IF NOT EXISTS idx_context_ws_status          ON workspace.context(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_context_ws_kind            ON workspace.context(workspace_id, kind);
    CREATE INDEX IF NOT EXISTS idx_record_contexts_ws_context ON workspace.record_contexts(workspace_id, context_id); -- records in a context
    CREATE INDEX IF NOT EXISTS idx_record_contexts_ws_record  ON workspace.record_contexts(workspace_id, record_id);  -- contexts of a record

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 196) ──
    -- A scalar-subquery GUC read evaluates once per query (InitPlan); NULLIF makes an
    -- unset GUC yield NULL → zero rows (fail-closed); ::uuid lets the predicate ride
    -- the workspace_id index.
    ALTER TABLE workspace.context ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_ws_isolation ON workspace.context;
    CREATE POLICY context_ws_isolation ON workspace.context FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    ALTER TABLE workspace.record_contexts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.record_contexts FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS record_contexts_ws_isolation ON workspace.record_contexts;
    CREATE POLICY record_contexts_ws_isolation ON workspace.record_contexts FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── GRANT hygiene — rls_tester probes every FORCE-RLS tenant table (test:grants-hygiene). ──
    -- Role-guarded + idempotent; rls_tester exists only in CI/test DBs (no-op in prod).
    -- The app role (agentworkspace_app) is covered by ALTER DEFAULT PRIVILEGES set at bootstrap.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context         TO rls_tester;
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.record_contexts TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.record_contexts;
    DROP TABLE IF EXISTS workspace.context;
  `);
};
