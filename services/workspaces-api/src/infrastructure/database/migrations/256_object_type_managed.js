// MANAGED object_types (RECORDS-NOTION-GRADE-SPEC §7.1) — module-owned spine types.
//
// A managed type is owned by a platform module whose domain service is the ONLY writer of its rows
// (goals today; board tasks/approvals as they fold onto records). The records engine enforces it at
// the use-case layer: generic record create/update/revoke and a generic schema redefine are rejected
// (403 ManagedObjectTypeError), so module invariants — e.g. "only the close path writes a goal's
// verdict" — cannot be bypassed through the generic records API. Reads, links, comments, views and
// promotion stay open. The flag is a ONE-WAY latch (defineObjectType ORs it on conflict).

exports.up = async function (pool) {
  await pool.query(`
    ALTER TABLE workspace.object_type ADD COLUMN IF NOT EXISTS managed boolean NOT NULL DEFAULT false;
    -- Latch the types already provisioned by their owning modules before the flag existed.
    UPDATE workspace.object_type SET managed = true WHERE key = 'goal' AND system = true;
  `);
};

exports.down = async function (pool) {
  await pool.query(`ALTER TABLE workspace.object_type DROP COLUMN IF EXISTS managed;`);
};
