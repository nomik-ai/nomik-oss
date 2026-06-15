// 🟡 INFRASTRUCTURE LAYER — mandate spend-reservation CONFIRMATION + leak detection.
//
// A mandate consume is reserve-BEFORE-execute: tryConsume commits the
// grant_dispatch lock + consumed + a +debit, THEN the dispatcher runs the
// external payment. On a caught failure it reverseConsume()s. But a HARD crash
// (OOM / SIGKILL / deploy) between the reservation commit and the handler
// completing leaks the reservation — budget stays consumed, the dispatch is
// "already executed", and no reversal ever runs. It errs SAFE (under-spend), but
// the budget silently drains without real payments.
//
// We can't auto-reverse a stale reservation: post-hoc it's indistinguishable from
// a real payment (both leave the same rows), so reversing could free
// already-spent budget. Instead we make completion OBSERVABLE:
//   - confirmed_at — the dispatcher stamps it after the handler succeeds. A
//     reservation that never confirms is either in-flight or crash-leaked.
//   - flagged_at  — the sweep stamps it when it surfaces a stale (unconfirmed,
//     past the action timeout) reservation to the operator, so it flags ONCE,
//     not every tick. Operator verifies at the provider + revokes/adjusts.

exports.up = async function (pool) {
  await pool.query(`
    ALTER TABLE workspace.grant_dispatch
      ADD COLUMN IF NOT EXISTS confirmed_at timestamptz,
      ADD COLUMN IF NOT EXISTS flagged_at   timestamptz;
  `);
  // Partial index for the sweep's hot path: find unconfirmed, not-yet-flagged
  // reservations by age. Tiny (only the in-flight/leaked tail qualifies).
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_grant_dispatch_unconfirmed
      ON workspace.grant_dispatch (created_at)
      WHERE confirmed_at IS NULL AND flagged_at IS NULL;
  `);
};

exports.down = async function (pool) {
  await pool.query(`DROP INDEX IF EXISTS workspace.idx_grant_dispatch_unconfirmed;`);
  await pool.query(`
    ALTER TABLE workspace.grant_dispatch
      DROP COLUMN IF EXISTS confirmed_at,
      DROP COLUMN IF EXISTS flagged_at;
  `);
};
