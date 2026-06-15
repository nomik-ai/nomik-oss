// WS-ISO production hardening — per-plan NATS account JWT limits.
//
// Pre-hardening every workspace got `-1` (unlimited) across the wire budget,
// connection count, and subscription count. A noisy or compromised Free
// workspace could open thousands of connections + millions of subscriptions
// and exhaust the broker for every other tenant. These per-tier ceilings make
// the broker enforce a hard cap per-account at the JWT layer.
//
// The ceilings are bound to the billing plan tier (free/pro/business/enterprise)
// and applied at workspace-create when the account JWT is signed. A tier change
// via the Stripe webhook should re-mint + push a new account JWT to the
// resolver — that flow is in WS9's territory (`PlanTierSync.applyTier`).

/** The billing plan tiers that map to NATS account limits. Matches the
 *  CHECK constraint on billing.plan(id) — free/pro/business/enterprise.
 *  Anything else falls back to Free (the conservative default for an
 *  unrecognized plan id, e.g. a row from a future billing schema). */
export type PlanTier = 'free' | 'pro' | 'business' | 'enterprise';

/** Shape of the limits we pass into generateAccount(...). Subset of
 *  NatsLimits + AccountLimits + JetStreamLimits from @nats-io/jwt; the
 *  fields we explicitly cap. Anything not in this struct stays unlimited
 *  (the default behavior in generateAccount). */
export interface NatsAccountLimits {
  /** Total bytes per second the account may publish across all subjects.
   *  -1 = unlimited. Cap on Free + Pro so a runaway agent doesn't saturate
   *  the broker; Enterprise stays unlimited. */
  readonly data: number;
  /** Max message payload size in bytes. Caps a single message — protects
   *  the broker from OOM via a giant blob from one client. */
  readonly payload: number;
  /** Max active subscriptions per-account. Each subscriber takes broker
   *  memory; an unbounded count is a tenant-isolation hole. */
  readonly subs: number;
  /** Max simultaneous connections per-account. A Free workspace shouldn't
   *  be able to open thousands of connections; this is the cap. */
  readonly conn: number;
  /** Max leaf-node connections per-account. We don't run leaf nodes today;
   *  capped at 0 for Free so the surface is closed by default. Pro+
   *  unlimited (the multi-region story relies on leaves). */
  readonly leaf: number;
}

/** Per-tier defaults. NATS is infrastructure (broker + JetStream store +
 *  KV) — every agent container, every workspace-web tab, every runtime-api
 *  pool member holds 1+ connections, and channel/KV watchers each take a
 *  subscription. Cap it like a database connection pool, not a rationed
 *  resource: generous on Free (a single operator running a small fleet +
 *  a couple browser tabs should NEVER hit the ceiling), more on Pro,
 *  unlimited on Enterprise. The earlier 10-conn ceiling was the root
 *  cause of the "Transport unavailable; retry shortly." Nomik incident
 *  — broker rejected the 11th conn with "maximum account active
 *  connections exceeded" and the squad MCP gave up forever. Free now
 *  matches Pro's conn cap (100) so headroom isn't a gating concern for
 *  the trial path; differentiation lives in subs/payload/leaf instead. */
const TIER_LIMITS: Record<PlanTier, NatsAccountLimits> = {
  free: {
    data: -1,
    payload: 1 * 1024 * 1024, // 1 MB
    subs: 500,
    conn: 100,
    leaf: 0,
  },
  pro: {
    data: -1,
    payload: 4 * 1024 * 1024, // 4 MB
    subs: 1000,
    conn: 100,
    leaf: -1,
  },
  business: {
    // Between Pro and Enterprise — a paying business workspace must not be
    // throttled below Pro (the bug this entry fixes: an unlisted tier fell
    // back to Free's ceilings, i.e. *below* Pro).
    data: -1,
    payload: 8 * 1024 * 1024, // 8 MB
    subs: 5000,
    conn: 200,
    leaf: -1,
  },
  enterprise: {
    data: -1,
    payload: 16 * 1024 * 1024, // 16 MB
    subs: 10_000,
    conn: 1000,
    leaf: -1,
  },
};

/** Resolve a billing plan tier to its NATS account JWT limits. An unknown
 *  plan id falls back to Free (defense-in-depth: an unrecognized future
 *  tier shouldn't accidentally grant unlimited capacity). */
export function getTierLimits(plan: string | null | undefined): NatsAccountLimits {
  const tier = (plan ?? 'free').toLowerCase();
  if (tier === 'free' || tier === 'pro' || tier === 'business' || tier === 'enterprise') {
    return TIER_LIMITS[tier];
  }
  return TIER_LIMITS.free;
}

/** Exposed for tests; do NOT use as a public read at runtime — call
 *  getTierLimits() to keep the resolution behavior (free fallback) honest. */
export const _TIER_LIMITS_INTERNAL = TIER_LIMITS;
