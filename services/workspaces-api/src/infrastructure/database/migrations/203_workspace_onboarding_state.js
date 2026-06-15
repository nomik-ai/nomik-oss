// 🟡 INFRASTRUCTURE LAYER — next-UX P0 (onboarding prep): per-workspace onboarding state.
//
// Backs the P1 "stellar onboarding" propose→confirm flow (wireframe 05-onboarding frames 45-47;
// MIGRATION-LEDGER P0.1): the magic-input → enrich → propose → provision pipeline needs its state
// to SURVIVE a refresh/abandon mid-flow, so it lives on the workspace row, not in client state.
//
//   onboarding_state             — where the flow is: enriching → proposing → provisioning → complete.
//                                  NULL = pre-next-UX workspace / flow never started (no backfill).
//   onboarding_enrichment_cache  — the enrichment result (domain-derived company facts, proposed
//                                  connector kinds, matched template id) so a re-entry doesn't re-pay
//                                  the enrichment call. JSONB, written once per enrich.
//
// Columns on the already-RLS-isolated workspaces row → NO policy change (007 isolates by id).
// Additive + idempotent + reversible; zero behavior change until the P1 onboarding endpoints wire it.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS onboarding_state TEXT
        CHECK (onboarding_state IN ('enriching', 'proposing', 'provisioning', 'complete')),
      ADD COLUMN IF NOT EXISTS onboarding_enrichment_cache JSONB;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      DROP COLUMN IF EXISTS onboarding_enrichment_cache,
      DROP COLUMN IF EXISTS onboarding_state;
  `);
};
