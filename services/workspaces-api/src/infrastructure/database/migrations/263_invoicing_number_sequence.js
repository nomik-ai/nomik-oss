// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE P0: the gapless per-workspace numbering primitive
// (INVOICING-ENGINE-SPEC §3). No sequence/counter existed; this adds one.
//
// WHY NOT a Postgres SEQUENCE: sequences advance on rollback → gaps. FR/EU (and most jurisdictions)
// mandate an UNBROKEN series. So numbering is a transactional COUNTER: `next_number(scope)` increments
// a row INSIDE the caller's transaction, so a rolled-back finalize gives the number BACK — no gap.
// A finalized invoice is never deleted (it's voided via a credit_note, its own series), so the live
// series never holes. Per (workspace_id, scope) → independent series for 'invoice', 'credit_note', etc.
//
// next_number is SECURITY DEFINER (the least-privilege app role can't touch the counter table directly,
// and the definer bypasses FORCE RLS) — so it SELF-SCOPES every read/write to app.current_workspace.
// Belt-and-suspenders: the table also carries the workspace isolation policy (the module_config shape).

exports.up = async function (pool) {
  return pool.query(`
    -- The per-(workspace, scope) gapless counter. \`next\` = the NEXT number to assign (starts at 1).
    CREATE TABLE IF NOT EXISTS workspace.number_sequence (
      workspace_id UUID        NOT NULL,
      scope        TEXT        NOT NULL,
      next         BIGINT      NOT NULL DEFAULT 1,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, scope)
    );

    ALTER TABLE workspace.number_sequence ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS number_sequence_select ON workspace.number_sequence;
    DROP POLICY IF EXISTS number_sequence_insert ON workspace.number_sequence;
    DROP POLICY IF EXISTS number_sequence_update ON workspace.number_sequence;
    CREATE POLICY number_sequence_select ON workspace.number_sequence FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY number_sequence_insert ON workspace.number_sequence FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY number_sequence_update ON workspace.number_sequence FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.number_sequence FORCE ROW LEVEL SECURITY;

    -- Assign the next number in a scope's series for the ACTIVE workspace, atomically + gaplessly.
    -- INSERT…ON CONFLICT takes a row lock, so concurrent callers serialize to distinct increasing values;
    -- the increment runs in the CALLER's transaction, so a rollback returns the number (no gap).
    CREATE OR REPLACE FUNCTION workspace.next_number(p_scope text)
      RETURNS bigint
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
    DECLARE
      ws        uuid;
      assigned  bigint;
    BEGIN
      ws := nullif(current_setting('app.current_workspace', true), '')::uuid;
      IF ws IS NULL THEN
        RAISE EXCEPTION 'next_number: no workspace context (app.current_workspace unset)' USING ERRCODE = 'check_violation';
      END IF;
      IF p_scope !~ '^[a-z][a-z0-9_]{0,40}$' THEN
        RAISE EXCEPTION 'next_number: invalid scope %', p_scope USING ERRCODE = 'check_violation';
      END IF;

      INSERT INTO workspace.number_sequence (workspace_id, scope, next)
        VALUES (ws, p_scope, 2)
      ON CONFLICT (workspace_id, scope)
        DO UPDATE SET next = workspace.number_sequence.next + 1, updated_at = now()
      RETURNING next - 1 INTO assigned;

      RETURN assigned;
    END;
    $$;

    -- Gapless uniqueness fence per document series: a partial UNIQUE expression index on the number
    -- (the task_id arbiter idiom, mig 259). Global across workspaces by design — the workspace_id-scoped
    -- writes keep tenancy intact, and a per-workspace number can only collide within its own workspace's
    -- finalize path, which this index rejects.
    CREATE UNIQUE INDEX IF NOT EXISTS ridx_invoice_number
      ON workspace.record ((workspace_id), (fields->>'invoice_number'))
      WHERE object_type = 'invoice' AND fields ? 'invoice_number';
    CREATE UNIQUE INDEX IF NOT EXISTS ridx_credit_note_number
      ON workspace.record ((workspace_id), (fields->>'credit_note_number'))
      WHERE object_type = 'credit_note' AND fields ? 'credit_note_number';

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT ON workspace.number_sequence TO agentworkspace_app;
        GRANT EXECUTE ON FUNCTION workspace.next_number(text) TO agentworkspace_app;
      END IF;
      -- The RLS-isolation test role probes FORCE-RLS tables directly (it does not go through
      -- the next_number SECURITY DEFINER), so it needs full DML — and the grants-hygiene gate
      -- (pre-flight for test:isolation) requires every tenant table to carry it. Matches the
      -- per-table convention (migs 239/240/243/244). Guarded: rls_tester is a test-only role.
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.number_sequence TO rls_tester;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.ridx_invoice_number;
    DROP INDEX IF EXISTS workspace.ridx_credit_note_number;
    DROP FUNCTION IF EXISTS workspace.next_number(text);
    DROP TABLE IF EXISTS workspace.number_sequence;
  `);
};
