// 🟡 INFRASTRUCTURE LAYER — next-UX P6 (IMPLEMENTATION-PLAN §117): the BUSINESS tier.
//
// Adds `business` as the full-SMB-suite tier, positioned free < pro < business < enterprise:
//   • free       — no modules.
//   • pro  ($49) — CRM (the entry module).
//   • business ($199) — the FULL suite: CRM + Finance + Support + Analytics, + audit. The "run your SMB
//                       on Nomik" tier.
//   • enterprise (custom) — everything + sso/onPrem + unlimited (negotiated per-deal).
//
// Two CHECKs gate the tier name (`billing.plan.id` + `workspace.workspaces.quota_tier`) — widen BOTH in the
// SAME migration as the plan seed (the platform `TierName`/`PlanId` unions + `TIERS` ceilings + the
// loadQuota live-resolve CASE land in code, lockstep). Additive + idempotent; the down migrates any rows
// off 'business' BEFORE narrowing (the documented rollback order, §207).

exports.up = async function (pool) {
  return pool.query(`
    -- Widen the plan-id CHECK to admit the new tier BEFORE seeding the plan.
    ALTER TABLE billing.plan DROP CONSTRAINT IF EXISTS plan_id_check;
    ALTER TABLE billing.plan ADD  CONSTRAINT plan_id_check CHECK (id IN ('free','pro','enterprise','business'));

    -- Widen the per-workspace quota_tier CHECK (mig 040) so a workspace can carry the business tier.
    ALTER TABLE workspace.workspaces DROP CONSTRAINT IF EXISTS workspaces_quota_tier_check;
    ALTER TABLE workspace.workspaces ADD  CONSTRAINT workspaces_quota_tier_check CHECK (quota_tier IN ('free','pro','enterprise','business'));

    -- Seed the Business plan: the full suite (all 4 modules) + audit; NOT sso/onPrem (those stay enterprise).
    INSERT INTO billing.plan (id, name, stripe_price_id, amount_cents, interval, entitlements)
    VALUES
      ('business', 'Business', NULL, 19900, 'month',
       '{"maxAgents":100,"maxWorkspaces":25,"maxSeats":50,"includedUsageUsd":null,"features":{"sso":false,"audit":true,"onPrem":false,"crm":true,"finance":true,"support":true,"analytics":true}}'::jsonb)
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
    -- Migrate any rows off 'business' before narrowing the CHECKs (documented rollback order).
    UPDATE billing.subscription SET plan_id = 'free' WHERE plan_id = 'business';
    UPDATE workspace.workspaces SET quota_tier = 'free' WHERE quota_tier = 'business';
    DELETE FROM billing.plan WHERE id = 'business';
    ALTER TABLE workspace.workspaces DROP CONSTRAINT IF EXISTS workspaces_quota_tier_check;
    ALTER TABLE workspace.workspaces ADD  CONSTRAINT workspaces_quota_tier_check CHECK (quota_tier IN ('free','pro','enterprise'));
    ALTER TABLE billing.plan DROP CONSTRAINT IF EXISTS plan_id_check;
    ALTER TABLE billing.plan ADD  CONSTRAINT plan_id_check CHECK (id IN ('free','pro','enterprise'));
  `);
};
