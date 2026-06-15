// 🟡 INFRASTRUCTURE LAYER - WS9 PR1: Stripe subscriptions + entitlements (D2 LOCKED).
//
// Seats + BYO-key only — no inference metering, no usage-records, no `usage_period`.
// Three tables under the `billing` schema (kept separate from `workspace` so the
// billing module stays clearly bounded for the later extract to a standalone
// `billing-api`):
//
//   plan            catalog mirror of Stripe products/prices. Seed-loaded
//                   (Free/Pro/Enterprise). Entitlements jsonb mirrors the in-code
//                   TIERS map in @nomik/platform/quotas (the technical enforcer),
//                   plus billing-only fields (maxWorkspaces/maxSeats/features).
//
//   subscription    one per workspace (UNIQUE workspace_id). Stripe-backed when
//                   `stripe_subscription_id` is set; the "everyone gets Free on
//                   create" path leaves both Stripe ids NULL.
//
//   stripe_event    webhook idempotency. PK = Stripe event id; replays no-op.
//
// Plus an additive nullable `stripe_customer_id` on workspace.workspaces.
//
// RLS choice — subscription/stripe_event run UNDER the workspaces-api service-trust
// path (the API gate enforces owner-role on read; the Stripe webhook has no JWT and
// resolves workspace_id from `stripe_subscription_id`). Putting these tables under
// FORCEd RLS would force the webhook handler to fake a workspaceContext on every
// event; we instead rely on the API gate (RBAC) as the authority and leave RLS off
// for this slice. Add RLS later if the perimeter widens.

exports.up = async function (pool) {
  return pool.query(`
    CREATE SCHEMA IF NOT EXISTS billing;

    CREATE TABLE IF NOT EXISTS billing.plan (
      id TEXT PRIMARY KEY
        CHECK (id IN ('free', 'pro', 'enterprise')),
      name TEXT NOT NULL,
      stripe_price_id TEXT,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      interval TEXT NOT NULL DEFAULT 'month'
        CHECK (interval IN ('month', 'year')),
      entitlements JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS billing.subscription (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      plan_id TEXT NOT NULL REFERENCES billing.plan(id),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'trialing', 'past_due', 'canceled', 'incomplete')),
      current_period_start TIMESTAMPTZ,
      current_period_end TIMESTAMPTZ,
      cancel_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uniq_subscription_workspace UNIQUE (workspace_id),
      CONSTRAINT uniq_subscription_stripe UNIQUE (stripe_subscription_id)
    );

    CREATE INDEX IF NOT EXISTS idx_subscription_workspace
      ON billing.subscription(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_subscription_status
      ON billing.subscription(status)
      WHERE status <> 'active';

    CREATE TABLE IF NOT EXISTS billing.stripe_event (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;

    -- Seed the catalog. Entitlements mirror the @nomik/platform/quotas TIERS map for
    -- the technical enforcer (maxAgents → max_agents) PLUS billing-only fields
    -- (maxWorkspaces/maxSeats/features). Updating the seed is idempotent via the
    -- ON CONFLICT UPDATE; bumping limits = re-run migrate (or run an ad-hoc).
    INSERT INTO billing.plan (id, name, stripe_price_id, amount_cents, interval, entitlements)
    VALUES
      ('free', 'Free', NULL, 0, 'month',
       '{"maxAgents":3,"maxWorkspaces":1,"maxSeats":3,"includedUsageUsd":null,"features":{"sso":false,"audit":false,"onPrem":false}}'::jsonb),
      ('pro', 'Pro', NULL, 4900, 'month',
       '{"maxAgents":25,"maxWorkspaces":5,"maxSeats":20,"includedUsageUsd":null,"features":{"sso":false,"audit":true,"onPrem":false}}'::jsonb),
      ('enterprise', 'Enterprise', NULL, 0, 'month',
       '{"maxAgents":null,"maxWorkspaces":null,"maxSeats":null,"includedUsageUsd":null,"features":{"sso":true,"audit":true,"onPrem":true}}'::jsonb)
    ON CONFLICT (id) DO UPDATE
      SET name = EXCLUDED.name,
          amount_cents = EXCLUDED.amount_cents,
          interval = EXCLUDED.interval,
          entitlements = EXCLUDED.entitlements,
          updated_at = now();
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces DROP COLUMN IF EXISTS stripe_customer_id;
    DROP TABLE IF EXISTS billing.stripe_event;
    DROP TABLE IF EXISTS billing.subscription;
    DROP TABLE IF EXISTS billing.plan;
    DROP SCHEMA IF EXISTS billing;
  `);
};
