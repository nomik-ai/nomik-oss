// 🟡 INFRASTRUCTURE — F2 Context Model: the resolved bi-temporal graph edge store (§10 F1/F2).
//
// Entities ARE records (the system ObjectTypes person/organization/saas_tool/invoice/commitment,
// seeded via modules/records/domain/fieldSchema.ts). The RELATIONSHIPS between them are
// bi-temporal EDGES here — a clean re-implementation of the POC `graphstore.mjs` `edge` table:
//   • bi-temporal: valid_from / valid_to; a superseding single-valued fact CLOSES the prior edge
//     (valid_to = now) instead of deleting it, so the graph remembers history (§6).
//   • F1 provenance envelope on EVERY edge: {sphere, trust, message_id, snippet|snippet_hash} —
//     "the owner said it" vs "an inbound email claimed it" vs "an agent inferred it".
//   • F1/§10.2: an inbound CLAIM is `proposed`; an untrusted/spoofed sender's fact stays `proposed`.
//
// FORCE-RLS isolates every edge on app.current_workspace (the same tenant fence as records/context).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.context_edge (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      subject_record  UUID NOT NULL REFERENCES workspace.record(id) ON DELETE CASCADE,
      predicate       TEXT NOT NULL,
      object_record   UUID REFERENCES workspace.record(id) ON DELETE CASCADE,  -- NULL for attribute edges
      value           TEXT,
      bucket          JSONB,                          -- {business, personal} weights (multi-valued, on the edge)
      -- bi-temporal lifecycle (§6)
      observed_at     TIMESTAMPTZ,
      valid_from      TIMESTAMPTZ,
      valid_to        TIMESTAMPTZ,                     -- NULL = current; set on supersession
      -- F1 provenance envelope
      sphere          TEXT NOT NULL CHECK (sphere IN ('inbound','owner','agent')),
      trust           TEXT NOT NULL CHECK (trust IN ('verified-sender','known','unverified','suspected-spoof')),
      message_id      TEXT,
      snippet         TEXT,                            -- D6: text for normal facts …
      snippet_hash    TEXT,                            -- … hash for sensitive (never the cleartext)
      confidence      NUMERIC,
      status          TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','dismissed')),
      created_by_principal_id UUID,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- ── Indexes — workspace_id-leading (the RLS predicate rides the leading col) ──
    CREATE INDEX IF NOT EXISTS idx_context_edge_ws_subj ON workspace.context_edge(workspace_id, subject_record, predicate);
    CREATE INDEX IF NOT EXISTS idx_context_edge_ws_obj  ON workspace.context_edge(workspace_id, object_record);
    -- "current edges of a subject" — the hot read; partial on valid_to IS NULL keeps it tight.
    CREATE INDEX IF NOT EXISTS idx_context_edge_current ON workspace.context_edge(workspace_id, subject_record, predicate) WHERE valid_to IS NULL;
    CREATE INDEX IF NOT EXISTS idx_context_edge_status  ON workspace.context_edge(workspace_id, status);

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (mirrors mig 196/228) ──
    ALTER TABLE workspace.context_edge ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.context_edge FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS context_edge_ws_isolation ON workspace.context_edge;
    CREATE POLICY context_edge_ws_isolation ON workspace.context_edge FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- ── GRANT hygiene — rls_tester probes every FORCE-RLS tenant table (test:grants-hygiene). ──
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.context_edge TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.context_edge;`);
};
