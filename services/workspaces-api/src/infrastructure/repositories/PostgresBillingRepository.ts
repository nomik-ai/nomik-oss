// 🟡 INFRASTRUCTURE LAYER - WS9 billing repository (PR1: schema + entitlements, no Stripe).
//
// Persistence layer for the catalog (billing.plan), workspace subscriptions
// (billing.subscription), and webhook idempotency (billing.stripe_event). Service-trust:
// no RLS context required (see migration 050 for the rationale; the API gate enforces
// owner-role at the route layer). Workspace-scoped reads always take workspaceId as a
// parameter — the repo never trusts a caller-asserted plan.

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  PlanId,
  SubscriptionStatus,
  Plan,
  PlanEntitlements,
  Subscription,
  BillingRepository
} from '../../domain/repositories/BillingRepository';

export type {
  PlanId,
  SubscriptionStatus,
  Plan,
  PlanEntitlements,
  Subscription,
  BillingRepository
} from '../../domain/repositories/BillingRepository';
// No-paywall default plan for newly-materialized subscriptions (see the constant).
import { DEFAULT_PLAN_ID } from '../../domain/repositories/BillingRepository';

interface PlanRow {
  id: PlanId;
  name: string;
  stripe_price_id: string | null;
  amount_cents: number;
  interval: 'month' | 'year';
  entitlements: PlanEntitlements;
}

interface SubscriptionRow {
  id: string;
  workspace_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  plan_id: PlanId;
  status: SubscriptionStatus;
  current_period_start: Date | null;
  current_period_end: Date | null;
  cancel_at: Date | null;
}

export class PostgresBillingRepository implements BillingRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  // WS9 C3 — env-driven price-id wiring. Called once at boot (server.ts) so the
  // operator can set STRIPE_PRICE_PRO / STRIPE_PRICE_BUSINESS / STRIPE_PRICE_ENTERPRISE
  // without an ad-hoc SQL session. Idempotent (no-op if the env is unset or the row is
  // already at the desired value). Touches only stripe_price_id; entitlements
  // remain code-driven (migration 050/223 seed).
  async syncStripePriceIdsFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<{
    updated: Array<{ planId: PlanId; priceId: string }>;
  }> {
    const updates: Array<{ planId: PlanId; envKey: string; priceId: string | null }> = [
      { planId: 'pro',        envKey: 'STRIPE_PRICE_PRO',        priceId: env.STRIPE_PRICE_PRO ?? null },
      // business is a real $199 self-serve tier (mig 223) — without this its stripe_price_id stays
      // NULL and every business checkout (workspace AND org) 422s "no Stripe price configured".
      { planId: 'business',   envKey: 'STRIPE_PRICE_BUSINESS',   priceId: env.STRIPE_PRICE_BUSINESS ?? null },
      { planId: 'enterprise', envKey: 'STRIPE_PRICE_ENTERPRISE', priceId: env.STRIPE_PRICE_ENTERPRISE ?? null },
    ];
    const applied: Array<{ planId: PlanId; priceId: string }> = [];
    for (const u of updates) {
      if (!u.priceId) continue;
      const r = await this.db.query(
        `UPDATE billing.plan
            SET stripe_price_id = $2, updated_at = now()
            WHERE id = $1 AND COALESCE(stripe_price_id, '') <> $2`,
        [u.planId, u.priceId]
      );
      if (r.rowCount > 0) {
        applied.push({ planId: u.planId, priceId: u.priceId });
        this.logger.info('Stripe price id applied from env', {
          planId: u.planId,
          envKey: u.envKey,
        });
      }
    }
    return { updated: applied };
  }

  async listPlans(): Promise<Plan[]> {
    const result: QueryResult<PlanRow> = await this.db.query(
      `SELECT id, name, stripe_price_id, amount_cents, interval, entitlements
         FROM billing.plan
         ORDER BY amount_cents ASC`
    );
    return result.rows.map(rowToPlan);
  }

  async getPlan(planId: PlanId): Promise<Plan | null> {
    const result: QueryResult<PlanRow> = await this.db.query(
      `SELECT id, name, stripe_price_id, amount_cents, interval, entitlements
         FROM billing.plan WHERE id = $1 LIMIT 1`,
      [planId]
    );
    const row = result.rows[0];
    return row ? rowToPlan(row) : null;
  }

  // Subscriptions are 1:1 with workspaces. `getOrCreateDefault` materializes the
  // implicit subscription the first time the API is asked about a workspace that
  // has no row — keeps the entitlement endpoint always-answers. The default plan
  // is DEFAULT_PLAN_ID ('enterprise' — no-paywall product default).
  async getSubscriptionByWorkspace(workspaceId: string): Promise<Subscription | null> {
    const result: QueryResult<SubscriptionRow> = await this.db.query(
      `SELECT id, workspace_id, stripe_customer_id, stripe_subscription_id,
              plan_id, status, current_period_start, current_period_end, cancel_at
         FROM billing.subscription WHERE workspace_id = $1 LIMIT 1`,
      [workspaceId]
    );
    const row = result.rows[0];
    return row ? rowToSubscription(row) : null;
  }

  async getOrCreateDefaultSubscription(workspaceId: string): Promise<Subscription> {
    const existing = await this.getSubscriptionByWorkspace(workspaceId);
    if (existing) return existing;
    const result: QueryResult<SubscriptionRow> = await this.db.query(
      `INSERT INTO billing.subscription (workspace_id, plan_id, status)
         VALUES ($1, $2, 'active')
         ON CONFLICT (workspace_id) DO UPDATE SET updated_at = now()
         RETURNING id, workspace_id, stripe_customer_id, stripe_subscription_id,
                   plan_id, status, current_period_start, current_period_end, cancel_at`,
      [workspaceId, DEFAULT_PLAN_ID]
    );
    this.logger.info('Default subscription materialized', { workspaceId, planId: DEFAULT_PLAN_ID });
    return rowToSubscription(result.rows[0]);
  }

  // Webhook upsert — called from the Stripe webhook handler after re-fetching
  // the subscription from Stripe (the spec §8 "always re-fetch as source of
  // truth" rule). Idempotent on (workspace_id) so replays no-op.
  async upsertSubscription(input: {
    workspaceId: string;
    stripeCustomerId: string;
    stripeSubscriptionId: string;
    planId: PlanId;
    status: SubscriptionStatus;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    cancelAt: Date | null;
  }): Promise<Subscription> {
    const result: QueryResult<SubscriptionRow> = await this.db.query(
      `INSERT INTO billing.subscription
         (workspace_id, stripe_customer_id, stripe_subscription_id, plan_id, status,
          current_period_start, current_period_end, cancel_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (workspace_id) DO UPDATE
         SET stripe_customer_id = EXCLUDED.stripe_customer_id,
             stripe_subscription_id = EXCLUDED.stripe_subscription_id,
             plan_id = EXCLUDED.plan_id,
             status = EXCLUDED.status,
             current_period_start = EXCLUDED.current_period_start,
             current_period_end = EXCLUDED.current_period_end,
             cancel_at = EXCLUDED.cancel_at,
             updated_at = now()
       RETURNING id, workspace_id, stripe_customer_id, stripe_subscription_id,
                 plan_id, status, current_period_start, current_period_end, cancel_at`,
      [
        input.workspaceId,
        input.stripeCustomerId,
        input.stripeSubscriptionId,
        input.planId,
        input.status,
        input.currentPeriodStart,
        input.currentPeriodEnd,
        input.cancelAt,
      ]
    );
    // Mirror stripe_customer_id back onto workspace.workspaces (additive — keeps
    // a single place callers look for the customer id outside the subscription).
    // RLS-bypass on workspace.workspaces is via the service-trust path (no GUC);
    // narrow WHERE id = $1 means we touch exactly one row and FORCEd RLS will
    // reject if we ever try without an active context. For the webhook this is
    // intentional service-trust scope.
    //
    // PR4: also sync workspaces.quota_tier so the platform's requireQuota gate
    // immediately reflects the new plan (no second hop needed). Dunning policy:
    //   active|trialing → tier = plan_id              (paid → entitled)
    //   canceled        → tier = 'free'               (immediate downgrade)
    //   past_due|incomplete → keep current tier        (grace; cap may still pause)
    const effectiveTier = tierForStatus(input.planId, input.status);
    await this.db.query(
      `UPDATE workspace.workspaces
         SET stripe_customer_id = $2,
             quota_tier = COALESCE($3, quota_tier)
         WHERE id = $1`,
      [input.workspaceId, input.stripeCustomerId, effectiveTier]
    );
    this.logger.info('Subscription upserted from webhook', {
      workspaceId: input.workspaceId,
      planId: input.planId,
      status: input.status,
      tierApplied: effectiveTier ?? '(unchanged — grace)',
    });
    return rowToSubscription(result.rows[0]);
  }

  // Webhook idempotency — pre-check whether we've already processed this
  // event id. Pair with recordStripeEvent below (RECORD-AFTER-SUCCESS order
  // per Cleanup C1).
  async hasStripeEvent(eventId: string): Promise<boolean> {
    const result = await this.db.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM billing.stripe_event WHERE id = $1) AS exists`,
      [eventId]
    );
    return result.rows[0]?.exists === true;
  }

  // Webhook idempotency — inserts the stripe event id (PK) AFTER successful
  // processing. Duplicate insert returns rowCount=0 (silent no-op — covers the
  // rare race where two webhooks for the same event id processed in parallel;
  // all processor operations are idempotent so a double-process is safe).
  async recordStripeEvent(eventId: string, eventType: string): Promise<boolean> {
    const result = await this.db.query(
      `INSERT INTO billing.stripe_event (id, type) VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
      [eventId, eventType]
    );
    return result.rowCount > 0;
  }

  async getWorkspaceStripeCustomerId(workspaceId: string): Promise<string | null> {
    // service-trust path (used by /checkout to re-use an existing customer if
    // the workspace already has one). FORCEd RLS on workspace.workspaces blocks
    // the read without an active context, so this method is intentionally
    // narrow-by-id; callers in the API layer are owner-gated upstream.
    const result = await this.db.query<{ stripe_customer_id: string | null }>(
      `SELECT stripe_customer_id FROM workspace.workspaces WHERE id = $1 LIMIT 1`,
      [workspaceId]
    );
    return result.rows[0]?.stripe_customer_id ?? null;
  }
}

// PR4 dunning policy: resolve the effective workspace.quota_tier from
// (plan_id, status). Returns null for "do not change" (grace cases).
function tierForStatus(planId: PlanId, status: SubscriptionStatus): PlanId | null {
  if (status === 'active' || status === 'trialing') return planId;
  if (status === 'canceled') return 'free';
  // past_due / incomplete / unpaid → leave the tier as-is. Either Stripe will
  // succeed on retry (back to active) or the cap (PR4 §spend) will force a
  // pause via WS3. Avoids ping-ponging the tier on transient failures.
  return null;
}

function rowToPlan(row: PlanRow): Plan {
  return {
    id: row.id,
    name: row.name,
    stripePriceId: row.stripe_price_id,
    amountCents: row.amount_cents,
    interval: row.interval,
    entitlements: row.entitlements,
  };
}

function rowToSubscription(row: SubscriptionRow): Subscription {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    planId: row.plan_id,
    status: row.status,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    cancelAt: row.cancel_at,
  };
}
