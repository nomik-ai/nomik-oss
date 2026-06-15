// 🟡 INFRASTRUCTURE LAYER - WS9 Cleanup C1: FORCE RLS on billing.subscription.
//
// PR1's migration 050 left RLS off on subscription (service-trust justification
// in that file). Cleanup-pass: bring it in line with the rest of WS-ISO — every
// tenant-data table is FORCE RLS'd, and the webhook handler now binds a
// workspace context (runInWorkspace) before any subscription write. This means
// the only path that can read/write a workspace's subscription is one that has
// resolved + bound the workspace_id GUC — defense in depth on top of the API
// owner gate.
//
// billing.plan stays open (it's the public catalog, not tenant data).
// billing.stripe_event stays open (it's a service-internal idempotency ledger
// with NO workspace_id column — RLS would be meaningless).
//
// Idempotent (uses IF NOT EXISTS-style guards via DO blocks).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE billing.subscription ENABLE ROW LEVEL SECURITY;

    -- Drop any prior copies (idempotency) before re-creating with the canonical shape.
    DROP POLICY IF EXISTS subscription_select ON billing.subscription;
    DROP POLICY IF EXISTS subscription_insert ON billing.subscription;
    DROP POLICY IF EXISTS subscription_update ON billing.subscription;
    DROP POLICY IF EXISTS subscription_delete ON billing.subscription;

    CREATE POLICY subscription_select ON billing.subscription FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY subscription_insert ON billing.subscription FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY subscription_update ON billing.subscription FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY subscription_delete ON billing.subscription FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE billing.subscription FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE billing.subscription NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE billing.subscription DISABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS subscription_select ON billing.subscription;
    DROP POLICY IF EXISTS subscription_insert ON billing.subscription;
    DROP POLICY IF EXISTS subscription_update ON billing.subscription;
    DROP POLICY IF EXISTS subscription_delete ON billing.subscription;
  `);
};
