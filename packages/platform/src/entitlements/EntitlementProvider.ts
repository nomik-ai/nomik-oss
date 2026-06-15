// Seam A (open-core) — the authority that resolves a workspace's quota tier.
//
// The quota gate (`requireQuota` → `loadQuota`, ../quotas) must not know HOW a
// tier is decided. In the OSS edition every workspace is unlimited
// (UnlimitedEntitlementProvider). In Cloud the tier is resolved from
// billing.subscription (ee/entitlements/StripeEntitlementProvider) — that SQL
// lives in ee/ and is stripped from the OSS build.
//
// Chosen by the composition root that boots (never by an env fallback): OSS roots
// leave the unlimited default; cloud roots wire the Stripe resolver via
// loadEeModule('@nomik/platform/ee/entitlements'). See loadQuota in ../quotas.

import type { Database } from '../db/Database';
import type { TierName, TierQuotas } from '../quotas';

/** Tier names plus the OSS-only 'unlimited' sentinel (no ceilings — getEffectiveQuota
 *  treats an absent TIERS entry as unlimited, so 'unlimited' resolves to no limits). */
export type ResolvedTier = TierName | 'unlimited';

export interface ResolvedEntitlement {
  /** Effective tier for the workspace. 'unlimited' = no ceilings (OSS default). */
  tier: ResolvedTier;
  /** Per-workspace JSONB overrides merged ON TOP of the tier defaults. */
  overrides: Partial<TierQuotas>;
}

/** The authority `loadQuota` consults for a workspace's tier + overrides.
 *  `db` flows through (the cloud impl runs SQL under the request's RLS scope;
 *  the OSS impl ignores it). Returns null when the workspace is not visible
 *  (archived / cross-tenant) — loadQuota maps that to "no quota row". */
export interface EntitlementProvider {
  resolveTier(db: Database, workspaceId: string): Promise<ResolvedEntitlement | null>;
}
