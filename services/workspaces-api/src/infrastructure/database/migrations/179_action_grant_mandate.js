// GOVERNANCE-APPROVALS-AUTONOMY-MANDATE — mandate as an extended grant.
//
// A standing grant (158) authorizes an action TYPE — "@agent may SEND on gmail",
// unbounded, auto-minted on first approval. A MANDATE authorizes a QUANTITY —
// "@agent may spend ≤€500/tx, ≤€2,000/month, to these payees". Rather than a
// parallel table, a mandate is the SAME row with a budget attached (operator
// decision 2026-06-02): one primitive, one revoke path, one dispatcher branch.
//
//   • amount_cap IS NULL          → today's grant (uncapped permission).
//   • amount_cap / window_cap set  → a mandate (metered spend authority).
//
// THE SAFETY INVARIANT (DB-enforced): a capped authorization can NEVER be
// auto-minted — money is never implied from a single approval. A row with any
// cap MUST be source='signed' (an explicit, step-up-authenticated mandate). The
// CHECK constraint makes "approve one €450 payment → silently authorize all
// future payments" structurally impossible.
//
// Consumption is atomic at the dispatch chokepoint:
//   UPDATE … SET consumed = consumed + $amt
//    WHERE … AND $amt <= amount_cap AND consumed + $amt <= window_cap
// 0 rows → cap breached → fall back to an approval card (never a dead end).
// Every debit is appended to the immutable grant_debit ledger (the audit /
// VRP-evidence artifact). The window reconciler (Phase 5) resets `consumed` and
// advances `window_started` at each period boundary.

exports.up = async function (pool) {
  // ── 1. Extend action_grant with the optional budget envelope ──────────────
  await pool.query(`
    ALTER TABLE workspace.action_grant
      ADD COLUMN IF NOT EXISTS source         text NOT NULL DEFAULT 'auto',
      ADD COLUMN IF NOT EXISTS amount_cap     numeric(14,2),
      ADD COLUMN IF NOT EXISTS window_cap     numeric(14,2),
      ADD COLUMN IF NOT EXISTS window_kind    text,
      ADD COLUMN IF NOT EXISTS window_started timestamptz,
      ADD COLUMN IF NOT EXISTS consumed       numeric(14,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS currency       text,
      ADD COLUMN IF NOT EXISTS payee_match    jsonb,
      ADD COLUMN IF NOT EXISTS authorized_by  text,
      ADD COLUMN IF NOT EXISTS auth_hash      text;
  `);

  // source ∈ {auto, signed}. 'auto' = grant implied by an approval; 'signed' = a
  // mandate a human explicitly authorized (step-up auth).
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_source_chk,
      ADD CONSTRAINT action_grant_source_chk CHECK (source IN ('auto', 'signed'));
  `);

  // window_kind ∈ {day, week, month} when present.
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_window_kind_chk,
      ADD CONSTRAINT action_grant_window_kind_chk
        CHECK (window_kind IS NULL OR window_kind IN ('day', 'week', 'month'));
  `);

  // THE invariant: any cap ⇒ explicitly signed. Money is never auto-granted.
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_capped_is_signed_chk,
      ADD CONSTRAINT action_grant_capped_is_signed_chk
        CHECK ((amount_cap IS NULL AND window_cap IS NULL) OR source = 'signed');
  `);

  // consumed never negative.
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_consumed_nonneg_chk,
      ADD CONSTRAINT action_grant_consumed_nonneg_chk CHECK (consumed >= 0);
  `);

  // A signed mandate must BOUND spend (≥1 cap) — else it's unlimited authority,
  // which the consume path must never honor.
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_signed_has_cap_chk,
      ADD CONSTRAINT action_grant_signed_has_cap_chk
        CHECK (source <> 'signed' OR amount_cap IS NOT NULL OR window_cap IS NOT NULL);
  `);

  // A window cap is meaningless without a window kind to roll it over (and a
  // window kind without a cap caps nothing) — keep them coupled so the rollover
  // reconciler always applies to a windowed mandate.
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_window_coupled_chk,
      ADD CONSTRAINT action_grant_window_coupled_chk
        CHECK ((window_cap IS NULL) = (window_kind IS NULL));
  `);

  // ── 2. Immutable debit ledger — one row per in-envelope payment ───────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.grant_debit (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    uuid NOT NULL,
      grant_id        uuid NOT NULL REFERENCES workspace.action_grant(id) ON DELETE CASCADE,
      amount          numeric(14,2) NOT NULL,
      currency        text,
      payee           text,
      connector_kind  text NOT NULL,
      action_name     text NOT NULL,
      approval_id     text,
      dispatch_id     text,
      window_anchor   timestamptz NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now()
    );
  `);

  // Ledger render (per grant, newest first) + windowed-sum reconciliation.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS grant_debit_grant_ix
      ON workspace.grant_debit (workspace_id, grant_id, created_at DESC);
  `);

  await pool.query(`ALTER TABLE workspace.grant_debit ENABLE ROW LEVEL SECURITY;`);
  await pool.query(`ALTER TABLE workspace.grant_debit FORCE ROW LEVEL SECURITY;`);
  await pool.query(`
    DROP POLICY IF EXISTS grant_debit_tenant_isolation ON workspace.grant_debit;
    CREATE POLICY grant_debit_tenant_isolation ON workspace.grant_debit
      USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
  `);

  // Append-only: SELECT + INSERT only. No UPDATE / DELETE grant — a debit is an
  // immutable fact (the audit/VRP-evidence trail), never edited after the fact.
  await pool.query(`GRANT SELECT, INSERT ON workspace.grant_debit TO agentworkspace_app;`);

  // ── 3. Per-dispatch idempotency lock — so a retry can't double-consume or
  //       double-pay. SEPARATE from the append-only grant_debit ledger on
  //       purpose: a REVERSED dispatch (the payment failed/timed-out and
  //       reverseConsume restored the budget) must be FREED for a legitimate
  //       retry, so reverseConsume DELETEs its row. One row per (workspace,
  //       dispatch) = one in-flight-or-succeeded mandated execution; its absence
  //       means "never run, or reversed → retryable".
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.grant_dispatch (
      workspace_id  uuid NOT NULL,
      grant_id      uuid NOT NULL REFERENCES workspace.action_grant(id) ON DELETE CASCADE,
      dispatch_id   text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, dispatch_id)
    );
  `);
  await pool.query(`ALTER TABLE workspace.grant_dispatch ENABLE ROW LEVEL SECURITY;`);
  await pool.query(`ALTER TABLE workspace.grant_dispatch FORCE ROW LEVEL SECURITY;`);
  await pool.query(`
    DROP POLICY IF EXISTS grant_dispatch_tenant_isolation ON workspace.grant_dispatch;
    CREATE POLICY grant_dispatch_tenant_isolation ON workspace.grant_dispatch
      USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
  `);
  // SELECT + INSERT + DELETE: DELETE is needed so reverseConsume can free a
  // reversed dispatch. (Unlike grant_debit, this is a lock, not a ledger.)
  await pool.query(`GRANT SELECT, INSERT, DELETE ON workspace.grant_dispatch TO agentworkspace_app;`);
};

exports.down = async function (pool) {
  await pool.query(`DROP TABLE IF EXISTS workspace.grant_dispatch CASCADE;`);
  await pool.query(`DROP TABLE IF EXISTS workspace.grant_debit CASCADE;`);
  await pool.query(`
    ALTER TABLE workspace.action_grant
      DROP CONSTRAINT IF EXISTS action_grant_source_chk,
      DROP CONSTRAINT IF EXISTS action_grant_window_kind_chk,
      DROP CONSTRAINT IF EXISTS action_grant_capped_is_signed_chk,
      DROP CONSTRAINT IF EXISTS action_grant_consumed_nonneg_chk,
      DROP CONSTRAINT IF EXISTS action_grant_signed_has_cap_chk,
      DROP CONSTRAINT IF EXISTS action_grant_window_coupled_chk,
      DROP COLUMN IF EXISTS source,
      DROP COLUMN IF EXISTS amount_cap,
      DROP COLUMN IF EXISTS window_cap,
      DROP COLUMN IF EXISTS window_kind,
      DROP COLUMN IF EXISTS window_started,
      DROP COLUMN IF EXISTS consumed,
      DROP COLUMN IF EXISTS currency,
      DROP COLUMN IF EXISTS payee_match,
      DROP COLUMN IF EXISTS authorized_by,
      DROP COLUMN IF EXISTS auth_hash;
  `);
};
