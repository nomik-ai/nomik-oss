// WS-ISO PR6 — per-workspace quota ceilings.
//
// Two layers:
//   1. **Tier defaults** — a baked map (`TIERS`) by tier name. Source of truth
//      for "what does a `free` workspace get?". Adding a tier = code change.
//   2. **Per-workspace overrides** — JSONB column (`quota_overrides`) on
//      workspace.workspaces, merged ON TOP of the tier defaults. Set to grant
//      extra capacity to a specific workspace without bumping its tier
//      (oncall relief, design partner, internal staff workspace, …).
//
// Resolution order, by `getEffectiveQuota(tier, overrides, dim)`:
//   overrides[dim] > TIERS[tier][dim] > undefined  (caller treats undefined as
//                                                    "unlimited" — never set
//                                                    silently to 0).
//
// The middleware `requireQuota(db, dim, count)` 429s the request when the
// current count (resolved per-request via the `count` callback) is at or above
// the effective ceiling. Pair AFTER `requireRole(db, 'member')` so req.ctx is
// populated; `count` runs inside the request's RLS context so it sees only the
// caller's workspace.

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { LRUCache } from 'lru-cache';
import type { Database } from '../db/Database';
import type { AuthzRequest } from '../authz';
import type { EntitlementProvider, ResolvedTier } from '../entitlements/EntitlementProvider';
import { UnlimitedEntitlementProvider } from '../entitlements/UnlimitedEntitlementProvider';

// In-process LRU for the tier+overrides resolution. Tier changes are driven
// by a Stripe webhook (rare, eventually-consistent already) or an ops
// override write — neither needs sub-second propagation across the cluster.
// 60 s TTL keeps the lag bounded; `invalidateQuotaCache(workspaceId)` is
// exported so writers in workspaces-api / billing webhooks can punch the
// entry on demand. Positive cache only.
const QUOTA_CACHE_TTL_MS = 60_000;
const quotaCache = new LRUCache<string, QuotaRow>({
  max: 10_000,
  ttl: QUOTA_CACHE_TTL_MS,
});
/** Drop the cached quota for a workspace — call on Stripe webhook tier
 *  changes or ops override writes if they happen in the same process. */
export function invalidateQuotaCache(workspaceId: string): void {
  quotaCache.delete(workspaceId.toLowerCase());
}
/** Test-only — drop everything. */
export function __resetQuotaCache(): void { quotaCache.clear(); }

// Seam A (open-core) — the injected tier authority `loadQuota` consults.
//
// Defaults to UnlimitedEntitlementProvider: with NO wiring, every workspace is
// unlimited (the OSS posture). Cloud composition roots override this at boot with
// the billing-backed StripeEntitlementProvider (ee/entitlements) via
// setEntitlementProvider(). Last-write-wins (idempotent) so tsx hot-reload that
// re-runs boot wiring never crashes — matches the setEmailProvider precedent.
let entitlementProvider: EntitlementProvider = new UnlimitedEntitlementProvider();

/** Wire the tier authority. Cloud roots pass StripeEntitlementProvider; OSS roots
 *  leave the unlimited default (or pass UnlimitedEntitlementProvider explicitly). */
export function setEntitlementProvider(provider: EntitlementProvider): void {
  entitlementProvider = provider;
}

/** Quota dimensions known to the system. Adding one = wire it on the relevant
 *  use-case route + extend the TIERS map below. */
export type QuotaDimension =
  | 'max_agents'
  | 'max_concurrent_sessions'
  | 'max_storage_mb'
  | 'max_vault_secrets'
  | 'max_seats'        // workspace-scoped: members per workspace
  | 'max_workspaces';  // principal-scoped: workspaces owned by the principal

/** Per-tier ceilings. -1 / undefined = unlimited. */
export interface TierQuotas {
  max_agents?: number;
  max_concurrent_sessions?: number;
  max_storage_mb?: number;
  max_vault_secrets?: number;
  max_seats?: number;
  max_workspaces?: number;
}

/** Tier names that match the workspace.workspaces.quota_tier CHECK constraint
 *  (migration 040, widened to add 'business' in mig 223). Update the migration
 *  constraint when adding a tier. */
export type TierName = 'free' | 'pro' | 'enterprise' | 'business';

/** Source of truth for tier ceilings. Numbers are conservative defaults; tune
 *  per real product tiering before launch. -1 / undefined = unlimited. */
export const TIERS: Record<TierName, TierQuotas> = {
  // 2026-06-04: ALL dimensions bumped to effectively-unlimited-for-QA finite ceilings (operator).
  // Same intent as the earlier per-dimension QA bumps — the agents-training harness provisions
  // many throwaway workspaces/agents/members per session and the counts include archived rows
  // (teardown soft-archives; workspace_members persist). Kept FINITE on purpose: the gate treats
  // ONLY `undefined` as unlimited (`-1` would reject every request — see getEffectiveQuota), and
  // finite numbers preserve fail-closed semantics + a live signal to retighten.
  // REVISIT before launch — real per-tier limits are product-decided.
  free: {
    max_agents: 100_000,
    max_concurrent_sessions: 100_000,
    max_storage_mb: 10_000_000,
    max_vault_secrets: 100_000,
    max_seats: 100_000,
    max_workspaces: 100_000,
  },
  pro: {
    max_agents: 100_000,
    max_concurrent_sessions: 100_000,
    max_storage_mb: 10_000_000,
    max_vault_secrets: 100_000,
    max_seats: 100_000,
    max_workspaces: 100_000,
  },
  // The full-SMB-suite tier (mig 223). Generous finite ceilings (same QA posture as free/pro — REVISIT
  // before launch with real per-tier limits); enterprise stays unlimited above it.
  business: {
    max_agents: 100_000,
    max_concurrent_sessions: 100_000,
    max_storage_mb: 10_000_000,
    max_vault_secrets: 100_000,
    max_seats: 100_000,
    max_workspaces: 100_000,
  },
  enterprise: {
    // All unlimited — enterprise commits are negotiated per-deal, ceilings live
    // in the per-workspace override JSON.
  },
};

/** Resolve the effective quota for a (tier, overrides, dimension) tuple.
 *  Returns undefined when the dimension is unset at both layers (i.e. unlimited). */
export function getEffectiveQuota(
  tier: ResolvedTier,
  overrides: Partial<TierQuotas> | undefined | null,
  dim: QuotaDimension,
): number | undefined {
  const ov = overrides?.[dim];
  if (typeof ov === 'number') return ov;
  // 'unlimited' (OSS) has no TIERS entry → undefined → unlimited. The cast is safe:
  // the `?.` yields undefined for any tier absent from TIERS.
  const baseline = TIERS[tier as TierName]?.[dim];
  if (typeof baseline === 'number') return baseline;
  return undefined;
}

/** Count callback — given the request, return the workspace's current count
 *  for this dimension. Runs inside `workspaceContext`'s RLS scope, so a normal
 *  `db.query('SELECT count(*) FROM agent.agents')` returns ONLY the active
 *  workspace's rows. */
export type QuotaCountFn = (req: Request, db: Database) => Promise<number>;

interface QuotaRow {
  quota_tier: ResolvedTier;
  quota_overrides: Partial<TierQuotas>;
}

/** Resolve a workspace's effective quota row (tier + overrides) via the injected
 *  EntitlementProvider (Seam A). OSS → unlimited (no SQL); Cloud → live from
 *  billing.subscription (ee/entitlements/StripeEntitlementProvider). The in-process
 *  LRU and `invalidateQuotaCache` are edition-agnostic and stay here.
 *  Exported for the org-inheritance gate test; `requireQuota` is the production consumer. */
export async function loadQuota(db: Database, workspaceId: string): Promise<QuotaRow | null> {
  // Fast path — recently-resolved tier from the in-process LRU. Tier changes
  // come from a Stripe webhook or ops override; both can `invalidateQuotaCache`
  // in-process. Cross-process callers see at most QUOTA_CACHE_TTL_MS of lag.
  const cacheKey = workspaceId.toLowerCase();
  const cached = quotaCache.get(cacheKey);
  if (cached) return cached;
  const resolved = await entitlementProvider.resolveTier(db, workspaceId);
  if (!resolved) return null;
  const row: QuotaRow = { quota_tier: resolved.tier, quota_overrides: resolved.overrides };
  quotaCache.set(cacheKey, row);
  return row;
}

/** Optional overrides for the rejection body. WS9 callers (billing-driven
 *  dimensions like max_agents under a plan) pass `statusCode: 402` and
 *  `type: 'plan-limit'` so the response reads as a billing limit (Payment
 *  Required) rather than a generic rate-limit. Operational dimensions stay
 *  on the default 429. */
export interface RequireQuotaOptions {
  /** HTTP status code returned on quota hit. Default 429. WS9: 402. */
  statusCode?: number;
  /** Slug used in the problem+json `type` URL. Default 'quota-exceeded'. */
  type?: string;
  /** Title for the problem+json body. Default 'Quota exceeded'. */
  title?: string;
}

/** Per-workspace quota gate. Rejects (default 429, caller may override to 402
 *  for billing-driven limits) when the dimension count is at or above the
 *  effective ceiling. Order: AFTER `requireRole(db, 'member')` AND
 *  `workspaceContext(db)` (so req.ctx.workspaceId is set + RLS context bound).
 *  BEFORE the use-case handler so the limit is enforced upstream of any side
 *  effect. */
export function requireQuota(
  db: Database,
  dim: QuotaDimension,
  count: QuotaCountFn,
  options: RequireQuotaOptions = {},
): RequestHandler {
  const statusCode = options.statusCode ?? 429;
  const typeSlug = options.type ?? 'quota-exceeded';
  const title = options.title ?? 'Quota exceeded';
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const areq = req as AuthzRequest;
    const workspaceId = areq.ctx?.workspaceId;
    if (!workspaceId) {
      // requireRole upstream should have rejected this — defensive 401-ish
      // safety net rather than silently letting an unscoped call through.
      res.status(403).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/missing-workspace-context',
        title: 'Workspace context missing',
        status: 403,
        detail: 'requireQuota requires an active workspace context (pair after requireRole).',
        instance: req.path,
      });
      return;
    }
    try {
      const quota = await loadQuota(db, workspaceId);
      if (!quota) {
        // workspace not visible / archived — let downstream gates handle it.
        return next();
      }
      const ceiling = getEffectiveQuota(quota.quota_tier, quota.quota_overrides, dim);
      if (typeof ceiling !== 'number') {
        // Unlimited — pass through.
        return next();
      }
      const current = await count(req, db);
      res.setHeader('X-Quota-Dimension', dim);
      res.setHeader('X-Quota-Limit', String(ceiling));
      res.setHeader('X-Quota-Used', String(current));
      if (current >= ceiling) {
        res.status(statusCode).type('application/problem+json').json({
          type: `https://api.nomik.ai/problems/${typeSlug}`,
          title,
          status: statusCode,
          detail: `Workspace ${quota.quota_tier}-tier limit reached: ${dim}=${current}/${ceiling}.`,
          instance: req.path,
          dimension: dim,
          tier: quota.quota_tier,
          limit: ceiling,
          used: current,
        });
        return;
      }
      next();
    } catch {
      // Quota lookups must never silently bypass; fail closed (the user gets a
      // generic error, downstream tests + logs catch the regression).
      res.status(500).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/quota-check-failed',
        title: 'Quota check failed',
        status: 500,
        detail: 'Could not resolve workspace quota.',
        instance: req.path,
      });
    }
  };
}
