// 🟡 INFRASTRUCTURE LAYER — next-UX P6 (P6-A): suite MODULE entitlements on the plan catalog. The suite
// resolver gates a ramped, non-free module by `PlanEntitlements.features[<moduleId>]` (FLAG ∧ ENTITLEMENT
// ∧ EDITION). This seeds those keys onto the existing plan rows so the ENTITLEMENT axis is real:
//   free       → no modules           (everything LOCKED → upsell)
//   pro        → crm                  (the entry SMB module)
//   enterprise → crm/finance/support/analytics (the full suite)
//
// Merges into the EXISTING `features` object (jsonb_set + ||) — additive, idempotent (re-run overwrites
// the same keys), and leaves the platform features (sso/audit/onPrem) untouched. billing.plan is the
// public catalog (no RLS), so this is a plain data migration. Reversible (drops the module keys).
//
// NOTE: CRM is `free` in the suite registry today, so this doesn't change CRM's live state — it makes the
// entitlement axis correct for when a module is gated (P6-C) and for finance/support/analytics when they ramp.

const MODULES_BY_PLAN = {
  free: { crm: false, finance: false, support: false, analytics: false },
  pro: { crm: true, finance: false, support: false, analytics: false },
  enterprise: { crm: true, finance: true, support: true, analytics: true },
};

exports.up = async function (pool) {
  for (const [planId, modules] of Object.entries(MODULES_BY_PLAN)) {
    await pool.query(
      `UPDATE billing.plan
          SET entitlements = jsonb_set(
                entitlements,
                '{features}',
                COALESCE(entitlements->'features', '{}'::jsonb) || $2::jsonb
              ),
              updated_at = now()
        WHERE id = $1`,
      [planId, JSON.stringify(modules)],
    );
  }
};

exports.down = async function (pool) {
  for (const planId of Object.keys(MODULES_BY_PLAN)) {
    await pool.query(
      `UPDATE billing.plan
          SET entitlements = jsonb_set(
                entitlements,
                '{features}',
                (entitlements->'features') - 'crm' - 'finance' - 'support' - 'analytics'
              )
        WHERE id = $1`,
      [planId],
    );
  }
};
