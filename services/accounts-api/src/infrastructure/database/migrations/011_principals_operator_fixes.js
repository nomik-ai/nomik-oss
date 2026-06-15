// Fix-forward on migration 010 — found during P0 live-verify.
//
// Two bugs in 010:
//
//   1. 010 ran `DROP CONSTRAINT IF EXISTS principals_type_check` against
//      a constraint that didn't exist — the original name (verified at
//      services/accounts-api/.../migrations/003_create_principals.js) is
//      `valid_principal_type`, NOT `principals_type_check`. Net effect: the
//      old 2-value CHECK survives ALONGSIDE the new 3-value one. Inserts
//      with type='operator' still fail at the old constraint.
//
//   2. The other type-bound CHECK on identity.principals — `principal_ref`
//      (also in mig 003) — admits only `human` (with user_id) and `agent`
//      (with agent_id). Operator principals carry NEITHER user_id NOR
//      agent_id (the operator's actual identity lives in
//      backoffice.operators in a separate database; the row here is just
//      a stable principal id for audit references per spec §8.5). So
//      `principal_ref` must also be extended.
//
// This migration drops both old constraints and re-adds them with operator
// admitted. Backward-compatible: existing human + agent rows still pass
// the new versions of both constraints.
//
// 010 is left in place (already-applied; idempotent re-run is a no-op).
// 011 is what makes the operator principal kind actually usable.

exports.up = async function (db) {
  await db.query(`
    -- Drop the redundant constraint mig 010 created. IF EXISTS in case
    -- someone is replaying on a DB where 010 never ran.
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS principals_type_check;

    -- Drop the original type constraint (the one mig 010 *should* have
    -- dropped). Live name is valid_principal_type per mig 003.
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS valid_principal_type;

    ALTER TABLE identity.principals
      ADD CONSTRAINT valid_principal_type
        CHECK (type IN ('human', 'agent', 'operator'));

    -- Now principal_ref. Drop and re-add to admit the operator row shape
    -- (user_id NULL + agent_id NULL).
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS principal_ref;

    ALTER TABLE identity.principals
      ADD CONSTRAINT principal_ref CHECK (
        (type = 'human'    AND user_id IS NOT NULL AND agent_id IS NULL) OR
        (type = 'agent'    AND agent_id IS NOT NULL AND user_id IS NULL) OR
        (type = 'operator' AND user_id IS NULL     AND agent_id IS NULL)
      );
  `);
};
