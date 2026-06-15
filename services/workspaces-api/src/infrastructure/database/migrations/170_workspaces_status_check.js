// D-BO-24 — lock down workspace.workspaces.status enum at the SQL layer.
//
// Today (verified at services/workspaces-api/.../migrations/001_create_workspace_tables.js:13)
// the column is `VARCHAR(50) NOT NULL DEFAULT 'active'` with no CHECK
// constraint — any string can be inserted. Backoffice introduces an
// "operator_suspended" status as part of §5.2 + §6.5; that state is mutually
// exclusive with tenant-driven suspension and must be a known enum value.
//
// Strict CHECK rather than NOT VALID — on a fresh `./scripts/full-reset.sh
// --yes` only 'active' exists, so the constraint applies cleanly. If a stale
// tier carries unexpected values, this migration WILL fail conspicuously,
// surfacing the drift instead of hiding it.
//
// Numbering note: originally landed as `153_workspaces_status_check.js`, which
// collided with `153_security_definer_add_human_member.js` (two files, one
// prefix → ambiguous apply order). Renumbered to 170 (next free slot above the
// 169 high-water) per docs/specs/PROVISIONING-LIFECYCLE.md D-PROV-7. The body is
// idempotent (DROP CONSTRAINT IF EXISTS → ADD), so re-applying under the new
// filename in an environment that already ran the old `153_` name is a no-op.

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE workspace.workspaces
      DROP CONSTRAINT IF EXISTS workspaces_status_check;

    ALTER TABLE workspace.workspaces
      ADD CONSTRAINT workspaces_status_check
        CHECK (status IN ('active', 'suspended', 'operator_suspended', 'archived', 'erased'));
  `);
};
