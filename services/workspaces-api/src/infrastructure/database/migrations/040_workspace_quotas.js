// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR6: per-workspace quotas.
//
// G23 kill-switch is a binary pause; PR6 quotas are graduated tier-based ceilings
// (max_agents, max_concurrent_sessions, max_storage_mb, …) that 429 the caller
// BEFORE the use case hits the limit. Two columns:
//
//   quota_tier TEXT     non-null, defaults to 'free'. Resolves to a baked TIER
//                       map in @nomik/platform/quotas: `{ free: {…}, pro: {…} }`.
//                       Adding a new tier = a code-only change; resizing an
//                       existing tier = a code-only change. No per-row drift.
//
//   quota_overrides JSONB  optional, defaults to '{}'. Per-workspace exceptions
//                       (admin grants extra capacity, on-call relief, etc.).
//                       Shape: `{ "max_agents": 50, "max_storage_mb": 5000 }`.
//                       Read merged on top of the tier in
//                       `getEffectiveQuota(workspace, dimension)`.
//
// Idempotent + additive. The constraint allows-list pins the tier names so a
// typo at the API layer doesn't silently land an "unknown" tier that resolves
// to unlimited in the helper.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS quota_tier TEXT NOT NULL DEFAULT 'free'
        CHECK (quota_tier IN ('free', 'pro', 'enterprise')),
      ADD COLUMN IF NOT EXISTS quota_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;

    -- Fast lookup when querying "all workspaces on this tier" (analytics + tier
    -- migrations); partial index keeps free-tier (the bulk) out of the index.
    CREATE INDEX IF NOT EXISTS idx_workspaces_quota_tier
      ON workspace.workspaces(quota_tier)
      WHERE quota_tier <> 'free';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_workspaces_quota_tier;
    ALTER TABLE workspace.workspaces
      DROP COLUMN IF EXISTS quota_overrides,
      DROP COLUMN IF EXISTS quota_tier;
  `);
};
