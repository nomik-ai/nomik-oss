// Board-on-records Stage A (BOARD-ON-RECORDS-HANDOFF §1.A) — the task record's identity key.
//
// Task records mirror KV board tasks (object_type='task'); their identity is the KV task id stored
// at fields->>'task_id' (TEXT `t-…` — never the record uuid). The projector upserts by it, so it
// needs a partial UNIQUE expression index — which is ALSO the ON CONFLICT arbiter:
//
//   INSERT … ON CONFLICT ((fields->>'task_id')) WHERE object_type = 'task' DO UPDATE …
//
// Promotion (workspace.promote_record_field) deliberately builds only NON-unique indexes, so this is
// a one-off DDL, like the record table itself. Global across workspaces by design: KV task ids are
// uuid-suffixed (`t-<uuid>`), collision-free across tenants, and the projector's RLS-scoped writes
// keep tenancy intact regardless.

exports.up = async function (pool) {
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS ridx_task_record_task_id
      ON workspace.record ((fields->>'task_id'))
      WHERE object_type = 'task';
  `);
};

exports.down = async function (pool) {
  await pool.query(`DROP INDEX IF EXISTS workspace.ridx_task_record_task_id;`);
};
