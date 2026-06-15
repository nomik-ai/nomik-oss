// 🟡 INFRASTRUCTURE LAYER — billing.org_subscription (mig 224). `org_id` is metadata (§176); the table has
// NO RLS, so reads are gated by the workspace-join fence (resolution) or the org-membership controller (B).

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { OrgBillingRepository, OrgSubscription } from '@domain/repositories/OrgBillingRepository';
import type { PlanEntitlements, PlanId, SubscriptionStatus } from '@domain/repositories/BillingRepository';

interface OrgSubRow {
  org_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  plan_id: PlanId;
  status: SubscriptionStatus;
  current_period_start: Date | null;
  current_period_end: Date | null;
  cancel_at: Date | null;
}

const SUB_COLS =
  'org_id, stripe_customer_id, stripe_subscription_id, plan_id, status, current_period_start, current_period_end, cancel_at';

const mapSub = (r: OrgSubRow): OrgSubscription => ({
  orgId: r.org_id,
  stripeCustomerId: r.stripe_customer_id,
  stripeSubscriptionId: r.stripe_subscription_id,
  planId: r.plan_id,
  status: r.status,
  currentPeriodStart: r.current_period_start,
  currentPeriodEnd: r.current_period_end,
  cancelAt: r.cancel_at,
});

export class PostgresOrgBillingRepository implements OrgBillingRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async getOrgSubscription(orgId: string): Promise<OrgSubscription | null> {
    const r: QueryResult<OrgSubRow> = await this.db.query(
      `SELECT ${SUB_COLS} FROM billing.org_subscription WHERE org_id = $1`,
      [orgId],
    );
    return r.rows[0] ? mapSub(r.rows[0]) : null;
  }

  async getOrgEntitlementsForWorkspace(workspaceId: string): Promise<{ planId: PlanId; entitlements: PlanEntitlements } | null> {
    // workspace.org_id → the org's ACTIVE subscription → plan entitlements. The JOIN goes through
    // workspace.workspaces (FORCE RLS), so the per-workspace fence gates which org's plan you can reach.
    const r: QueryResult<{ plan_id: PlanId; entitlements: PlanEntitlements }> = await this.db.query(
      `SELECT os.plan_id, p.entitlements
         FROM workspace.workspaces w
         JOIN billing.org_subscription os ON os.org_id = w.org_id AND os.status IN ('active','trialing')
         JOIN billing.plan p ON p.id = os.plan_id
        WHERE w.id = $1
        LIMIT 1`,
      [workspaceId],
    );
    const row = r.rows[0];
    return row ? { planId: row.plan_id, entitlements: row.entitlements } : null;
  }

  async upsertOrgSubscription(input: {
    orgId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    planId: PlanId;
    status: SubscriptionStatus;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    cancelAt: Date | null;
  }): Promise<OrgSubscription> {
    const r: QueryResult<OrgSubRow> = await this.db.query(
      `INSERT INTO billing.org_subscription
         (org_id, stripe_customer_id, stripe_subscription_id, plan_id, status, current_period_start, current_period_end, cancel_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_id) DO UPDATE SET
         stripe_customer_id     = EXCLUDED.stripe_customer_id,
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         plan_id                = EXCLUDED.plan_id,
         status                 = EXCLUDED.status,
         current_period_start   = EXCLUDED.current_period_start,
         current_period_end     = EXCLUDED.current_period_end,
         cancel_at              = EXCLUDED.cancel_at,
         updated_at             = now()
       RETURNING ${SUB_COLS}`,
      [input.orgId, input.stripeCustomerId, input.stripeSubscriptionId, input.planId, input.status, input.currentPeriodStart, input.currentPeriodEnd, input.cancelAt],
    );
    return mapSub(r.rows[0]);
  }
}
