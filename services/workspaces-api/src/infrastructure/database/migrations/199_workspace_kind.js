// 🟡 INFRASTRUCTURE LAYER — next-UX P1 (spaces): workspaces.kind spatial classifier.
//
// `kind` classifies a workspace by its SPATIAL role in the 3-level shell:
//   team     — a shared, multi-member workspace (the default; every existing row backfills here).
//   personal — a member's private space (one per owner; auto-provisioned at signup; quota-exempt).
//   org      — reserved for the organization-as-global-workspace tier (P5; no rows yet).
//
// Orthogonal to `workspaces.type` ('standard'|'collaborative'|…), which is deliberately NOT folded
// into kind — type is a product/billing classifier, kind is spatial. P1 keeps them separate (see
// docs/design/next-ux/wiring/01-spaces.md; a future consolidation may revisit).
//
// No RLS change — kind never enters the RLS predicate (007_workspace_rls_force isolates the row by
// id). Additive + idempotent + reversible. Existing rows stamp 'team' via the DEFAULT.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'team'
        CHECK (kind IN ('team', 'personal', 'org'));

    -- Fast lookup for non-team spaces (personal/org are the minority; keep 'team' — the bulk — out).
    CREATE INDEX IF NOT EXISTS idx_workspaces_kind
      ON workspace.workspaces(kind)
      WHERE kind <> 'team';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workspaces_kind;
    ALTER TABLE workspace.workspaces
      DROP COLUMN IF EXISTS kind;
  `);
};
