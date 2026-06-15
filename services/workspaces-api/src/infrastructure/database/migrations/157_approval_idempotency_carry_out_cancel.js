// 🟡 INFRASTRUCTURE LAYER — APPROVAL-FLOW-REDESIGN v0.2 Phase α2.
//
// Extends workspace.action_approval (migration 128) with the v0.2 fields the
// canonical Approval shape adds (REDESIGN §4.2). All additive + nullable so
// pre-v0.2 in-flight rows continue to read cleanly. Migration 128's RLS
// policy (action_approval_isolation) is untouched — these are ALTER ADD on a
// table the policy already covers.
//
// Columns added:
//   idempotency_key        TEXT   — request-side dedup key (R21 / D-AP-21).
//                                    Optional; when set, the repo's create()
//                                    returns any existing non-rejected row
//                                    instead of inserting a duplicate.
//   carrying_out_started_at TIMESTAMPTZ — when the platform executor started
//                                    invoking the held action (D-AG-5 /
//                                    D-AP-17 — the running spinner).
//   executed_at            TIMESTAMPTZ — terminal success timestamp (was
//                                    implicit before; explicit for v0.2
//                                    transition events D-AP-10).
//   failed_at              TIMESTAMPTZ — terminal failure timestamp.
//   expired_at             TIMESTAMPTZ — terminal expiry timestamp.
//   cancelled_at           TIMESTAMPTZ — requester retracted (D-AP-11).
//   cancel_reason          TEXT       — free-text rationale on cancel.
//   failure_detail         TEXT       — free-text "verify externally" detail
//                                    on stuck-approved recovery (D-AP-22).
//   thread_id              TEXT       — thread the widget was attached to.
//   message_id             TEXT       — message the widget was attached to.
//   backend                TEXT CHECK(kv|pg) — explicit transport
//                                    discriminator that replaces the implicit
//                                    risk_category sniff at MessageRow.tsx:206
//                                    (REDESIGN §C8). NULL on pre-v0.2 rows.
//
// CHECK constraint on `status` is REPLACED to admit the two new storable
// states (`carrying-out`, `cancelled`). The old IN-list is dropped + a new
// one CREATED in a single migration — PG's CHECK is whole-table validated on
// ADD, so an existing row that violates would fail; but every existing row
// has a status from the OLD set, which is a STRICT SUBSET of the NEW set, so
// the re-create can't fail. Idempotent: the DROP IF EXISTS skips a missing
// constraint, the ADD CONSTRAINT will collide if rerun — guarded with a
// DO block that checks pg_constraint first.
//
// UNIQUE PARTIAL INDEX on (workspace_id, idempotency_key) WHERE the key is
// set AND status is NOT IN ('expired','cancelled','denied'): closes R21 by
// making duplicate request_approval calls with the same idempotency key
// structurally impossible to insert WHEN an in-flight or terminal-success
// record already exists. Rejected outcomes (expired/cancelled/denied) free
// the key — the operator can re-request after a denial.
//
// Spec: docs/specs/APPROVAL-FLOW-REDESIGN.md v0.2 §9 Phase α2 + §8 R21.

exports.up = async function (pool) {
  await pool.query(`
    ALTER TABLE workspace.action_approval
      ADD COLUMN IF NOT EXISTS idempotency_key         TEXT,
      ADD COLUMN IF NOT EXISTS carrying_out_started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS executed_at             TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS failed_at               TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS expired_at              TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS cancelled_at            TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS cancel_reason           TEXT,
      ADD COLUMN IF NOT EXISTS failure_detail          TEXT,
      ADD COLUMN IF NOT EXISTS thread_id               TEXT,
      ADD COLUMN IF NOT EXISTS message_id              TEXT,
      ADD COLUMN IF NOT EXISTS backend                 TEXT;

    -- Explicit backend enum guard (NULL allowed for pre-v0.2 rows).
    DO $backend_check$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'action_approval_backend_check'
           AND conrelid = 'workspace.action_approval'::regclass
      ) THEN
        ALTER TABLE workspace.action_approval
          ADD CONSTRAINT action_approval_backend_check
            CHECK (backend IS NULL OR backend IN ('kv','pg'));
      END IF;
    END
    $backend_check$;

    -- Status enum: drop the pre-v0.2 IN-list, install the v0.2 8-status list.
    -- Every existing row has a status in the OLD list, which is a STRICT
    -- SUBSET of the NEW list (we only ADD 'carrying-out' + 'cancelled'), so
    -- the re-create can never fail validation.
    ALTER TABLE workspace.action_approval
      DROP CONSTRAINT IF EXISTS action_approval_status_check;
    ALTER TABLE workspace.action_approval
      ADD CONSTRAINT action_approval_status_check CHECK (status IN
        ('pending','approved','denied','expired','executed','failed',
         'carrying-out','cancelled'));

    -- R21 — idempotency-key dedup. Partial unique: a NULL key never dedups
    -- (most calls); a set key blocks duplicates only while the prior row is
    -- still in flight or a known-terminal-success state. Rejected outcomes
    -- (expired/cancelled/denied) free the key for re-request.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_approval_idem
      ON workspace.action_approval (workspace_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL
        AND status NOT IN ('expired','cancelled','denied');
  `);
};

exports.down = async function (pool) {
  await pool.query(`
    DROP INDEX IF EXISTS workspace.idx_action_approval_idem;

    ALTER TABLE workspace.action_approval
      DROP CONSTRAINT IF EXISTS action_approval_status_check;
    ALTER TABLE workspace.action_approval
      ADD CONSTRAINT action_approval_status_check CHECK (status IN
        ('pending','approved','denied','expired','executed','failed'));

    ALTER TABLE workspace.action_approval
      DROP CONSTRAINT IF EXISTS action_approval_backend_check;

    ALTER TABLE workspace.action_approval
      DROP COLUMN IF EXISTS backend,
      DROP COLUMN IF EXISTS message_id,
      DROP COLUMN IF EXISTS thread_id,
      DROP COLUMN IF EXISTS failure_detail,
      DROP COLUMN IF EXISTS cancel_reason,
      DROP COLUMN IF EXISTS cancelled_at,
      DROP COLUMN IF EXISTS expired_at,
      DROP COLUMN IF EXISTS failed_at,
      DROP COLUMN IF EXISTS executed_at,
      DROP COLUMN IF EXISTS carrying_out_started_at,
      DROP COLUMN IF EXISTS idempotency_key;
  `);
};
