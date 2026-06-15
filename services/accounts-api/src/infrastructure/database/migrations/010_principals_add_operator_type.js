// D-BO-25 — identity.principals.type CHECK ALTER to admit 'operator'.
//
// Today (verified at services/accounts-api/.../migrations/003_create_principals.js:22)
// the constraint is `type IN ('human', 'agent')`. Backoffice introduces a third
// principal kind for the human operator (NOT a row in auth.users — see
// docs/specs/BACKOFFICE.md §1 for the why). This ALTER is backward-compatible:
// no existing row carries a new type value, so nothing is invalidated.
//
// The new 'operator' principal id is referenced from backoffice.audit_log's
// tenant-side mirror (workspace_audit_log primitive='operator.*'), per
// spec §8.5 — letting tenant audit show "operator did X" without exposing
// backoffice-internal identity.

exports.up = async function (db) {
  await db.query(`
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS principals_type_check;

    ALTER TABLE identity.principals
      ADD CONSTRAINT principals_type_check
        CHECK (type IN ('human', 'agent', 'operator'));
  `);
};
