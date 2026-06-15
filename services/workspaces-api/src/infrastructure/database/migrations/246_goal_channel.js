// 🟡 next-UX (frame 10) — the goal↔channel binding: a goal threads ONE discussion channel (the
// project↔channel 1:1 join, GOALS-AS-FIRST-CLASS §3.2 — "a project gets its own channel"). The
// channel lives in NATS KV (runtime-api), NOT Postgres, so this is a SOFT link — no FK is possible
// across the service boundary, same posture as workspace.board_task.channel_id. The id format is
// validated at the controller (CHANNEL_ID_RE) before it ever reaches here.
//
// Additive + nullable + idempotent + reversible. No backfill (existing goals have channel_id = NULL =
// "not threaded"). Inherits the table's FORCE RLS (no new policy). No index — channel_id is read with
// the goal row (findById), never filtered on.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal ADD COLUMN IF NOT EXISTS channel_id TEXT;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.goal DROP COLUMN IF EXISTS channel_id;
  `);
};
