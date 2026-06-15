// 🟡 INFRASTRUCTURE LAYER - WS7 P3: member_context_model — versioned model-of-you.
//
// Per the WS-DECISIONS-LOG note ("Model-of-you (D44) — versioned
// `member_context_model` table") + WS7 §2.6 (the Nomik's member-context duty):
//
// CLEAN SEPARATION OF MEMBER-CONTEXT STORAGE:
//   - `workspace.workspace_members.context_prefs` (migration 009/010)
//       = USER-OWNED prefs (detail_level / altitude / quiet_hours / autonomy /
//         nudges_opt_in). The member edits these via D45's PUT endpoint.
//   - `accounts-api identity.principals.context_default` (accounts-api 004)
//       = optional personal default the member opts into (D45).
//   - `workspace.member_context_model` (THIS TABLE)
//       = ORACLE-CURATED state. Every inference the Nomik makes about the
//         member ("works async best in PT mornings", "tends to ask follow-ups
//         on architecture decisions", …) appends a row carrying a `why` field
//         for glass-box transparency (D47). Old rows stay (versioned), the
//         current row is pinned by `workspace_members.current_context_model_id`
//         for fast reads.
//
// Why a SEPARATE table from `context_prefs` JSONB:
//   - JSONB is great for the user-owned slice (small, hand-edited, validated).
//   - The model-of-you is grow-forever (every inference adds a row); we need
//     query-on-version (e.g. "show me the Nomik's last 5 inferences with
//     reasons") which is awkward inside a single JSON blob.
//   - Glass-box governance (D47) requires per-inference rows the member can
//     edit/delete individually — not "edit the whole blob".
//
// RLS: rows are self-readable by their member + admin-readable in the
// workspace. The Nomik writes via the workspaces-api endpoint behind the
// `member_context.update_model` capability gate (WS7's parity registry).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.member_context_model (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      principal_id  UUID NOT NULL REFERENCES identity.principals(id) ON DELETE CASCADE,
      version       INT  NOT NULL,
      -- The model-of-you content. Free-form jsonb (the Nomik curates the
      -- shape); typical fields: summary, focus_areas[], communication_style,
      -- best_collab_window, prefers_explanations_at, recent_signals[]. Per-
      -- inference (NOT a single sprawling blob).
      model         JSONB NOT NULL,
      -- Glass-box justification: why the Nomik inferred this. Free text.
      -- Renders inline in the UI ("Nomik inferred X because Y").
      reason        TEXT NOT NULL,
      -- Who/what produced this row. Always 'oracle' today (D3 dedicated
      -- persona), open for future tooling that helps the member self-edit.
      author        VARCHAR(32) NOT NULL DEFAULT 'oracle',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uniq_member_context_model_version
        UNIQUE (workspace_id, principal_id, version),
      CONSTRAINT valid_reason CHECK (length(reason) >= 1)
    );

    CREATE INDEX IF NOT EXISTS idx_member_context_model_member
      ON workspace.member_context_model(workspace_id, principal_id, version DESC);

    -- Fast-read pointer on workspace_members. NULL = no Nomik inference yet
    -- (invited member at first run; the assemble_starter flow writes the
    -- first row).
    ALTER TABLE workspace.workspace_members
      ADD COLUMN IF NOT EXISTS current_context_model_id UUID
        REFERENCES workspace.member_context_model(id) ON DELETE SET NULL;

    ALTER TABLE workspace.member_context_model ENABLE ROW LEVEL SECURITY;

    -- Read: any member can read THEIR OWN model rows (read-own-context floor).
    -- Reading another member's model requires owner-role and is audited at
    -- the application layer (member_context.get_other gate — capability
    -- registry; the gate runs in workspaces-api before the SELECT). Here at
    -- the DB layer we keep the policy uniform: workspace-scoped, FORCEd.
    CREATE POLICY member_context_model_select ON workspace.member_context_model FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY member_context_model_insert ON workspace.member_context_model FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    -- No UPDATE policy — rows are immutable (versioned). Member-driven retune
    -- writes a NEW row (the Nomik re-infers from the member's input + nudge).
    CREATE POLICY member_context_model_delete ON workspace.member_context_model FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.member_context_model FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspace_members
      DROP COLUMN IF EXISTS current_context_model_id;
    DROP TABLE IF EXISTS workspace.member_context_model;
  `);
};
