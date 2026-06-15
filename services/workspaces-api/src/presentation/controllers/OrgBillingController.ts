// 🔴 PRESENTATION LAYER — org-as-billing-parent (Slice B): the org subscribe + read endpoints. Org billing
// lives in workspaces-api (where billing.* is); the org-membership gate reads identity.organization_member
// (NO RLS) keyed on `req.principal.id` (principalContext sets it — no workspace ctx, no SECDEF). `org_id`
// is metadata only (§176). The owner-gated checkout mirrors the workspace CheckoutController; 503 when
// Stripe is unconfigured (dev posture).

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, getPrincipalDisplay, type AuthzRequest, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BillingRepository, PlanId } from '../../domain/repositories/BillingRepository';
import type { OrgBillingRepository } from '../../domain/repositories/OrgBillingRepository';
import { StripeClient } from '@infrastructure/billing/StripeClient';

const PLAN_IDS: PlanId[] = ['free', 'pro', 'business', 'enterprise'];
type OrgRole = 'owner' | 'admin' | 'member';

export class OrgBillingController {
  constructor(
    private readonly db: Database,
    private readonly billing: BillingRepository,
    private readonly orgBilling: OrgBillingRepository,
    private readonly stripe: StripeClient,
    private readonly webBaseUrl: string,
    private readonly logger: Logger,
  ) {}

  // The caller's role in the org, or null if not a member. organization_member has no RLS; the principal id
  // comes from principalContext, so this is a plain gated read (a non-member sees null → 404 upstream).
  private async orgRole(orgId: string, principalId: string): Promise<OrgRole | null> {
    const r = await this.db.query<{ role: OrgRole }>(
      `SELECT role FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2`,
      [orgId, principalId],
    );
    return r.rows[0]?.role ?? null;
  }

  // GET /v1/organizations/:orgId/billing — the org's plan + subscription + the public catalog. Member-gated
  // (a non-member gets 404; existence not revealed).
  getOrgBilling = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const principalId = req.principal?.id;
      if (!principalId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const orgId = req.params.orgId;
      const role = await this.orgRole(orgId, principalId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', orgId, req.path, requestId)); return; }
      const subscription = await this.orgBilling.getOrgSubscription(orgId);
      const planId: PlanId = subscription?.planId ?? 'free';
      const plan = (await this.billing.getPlan(planId)) ?? (await this.billing.getPlan('free'));
      const plans = await this.billing.listPlans();
      res.status(200).json(ApiResponse.success({ subscription, plan, plans, role }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read org billing', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read org billing', req.path, requestId));
    }
  };

  // POST /v1/organizations/:orgId/billing/checkout {planId} — OWNER-only Stripe Checkout for the org's plan
  // (only an owner may change what every workspace in the org inherits). 503 if Stripe is unconfigured;
  // 409 if already on the plan; 422 if the plan has no stripe_price_id.
  createOrgCheckout = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const principalId = req.principal?.id;
      if (!principalId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const orgId = req.params.orgId;
      const role = await this.orgRole(orgId, principalId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', orgId, req.path, requestId)); return; }
      if (role !== 'owner') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner may change the organization plan', req.path, requestId)); return; }
      if (!this.stripe.isConfigured()) {
        res.status(503).json(ApiResponse.problem('stripe-not-configured', 'Stripe Not Configured', 503, 'Stripe is not configured (set STRIPE_SECRET_KEY).', req.path, { requestId }));
        return;
      }
      const planId = (req.body?.planId) as PlanId;
      if (!PLAN_IDS.includes(planId)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid planId', req.path, [{ field: 'planId', message: 'planId must be free|pro|business|enterprise', code: 'INVALID_VALUE', value: planId }], requestId));
        return;
      }
      const plan = await this.billing.getPlan(planId);
      if (!plan) { res.status(422).json(ApiResponse.validationProblem('Plan not in catalog', req.path, [], requestId)); return; }
      if (!plan.stripePriceId) {
        res.status(422).json(ApiResponse.validationProblem('Plan has no Stripe price configured', req.path, [{ field: 'planId', message: 'plan.stripe_price_id is null (set STRIPE_PRICE_<PLAN>)', code: 'INVALID_VALUE', value: planId }], requestId));
        return;
      }
      const current = await this.orgBilling.getOrgSubscription(orgId);
      if (current && current.planId === planId && current.status === 'active') {
        res.status(409).json(ApiResponse.problem('already-on-plan', 'Already On Plan', 409, `Organization already on plan '${planId}'.`, req.path, { requestId }));
        return;
      }
      const back = `${this.webBaseUrl}/organizations/${encodeURIComponent(orgId)}`;
      const session = await this.stripe.createCheckoutSession({
        orgId,
        planId,
        stripePriceId: plan.stripePriceId,
        successUrl: `${back}?billing=success`,
        cancelUrl: `${back}?billing=cancel`,
        customerId: current?.stripeCustomerId ?? undefined,
        customerEmail: getPrincipalDisplay(req).email,
      });
      res.status(200).json(ApiResponse.success({ checkoutUrl: session.url }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to start org checkout', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to start org checkout', req.path, requestId));
    }
  };

  // POST /v1/organizations/:orgId/billing/portal — OWNER-only Stripe Billing Portal for the org's sub. The
  // ONLY way to cancel/downgrade an org plan from the product (mirrors the workspace CheckoutController
  // portal). 503 if Stripe is unconfigured; 409 if the org never subscribed (no Stripe customer to manage).
  createOrgPortal = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const principalId = req.principal?.id;
      if (!principalId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const orgId = req.params.orgId;
      const role = await this.orgRole(orgId, principalId);
      if (!role) { res.status(404).json(ApiResponse.notFoundProblem('organization', orgId, req.path, requestId)); return; }
      if (role !== 'owner') { res.status(403).json(ApiResponse.forbiddenProblem('only an owner may manage the organization plan', req.path, requestId)); return; }
      if (!this.stripe.isConfigured()) {
        res.status(503).json(ApiResponse.problem('stripe-not-configured', 'Stripe Not Configured', 503, 'Stripe is not configured (set STRIPE_SECRET_KEY).', req.path, { requestId }));
        return;
      }
      const current = await this.orgBilling.getOrgSubscription(orgId);
      if (!current?.stripeCustomerId) {
        res.status(409).json(ApiResponse.problem('no-stripe-customer', 'No Stripe Customer', 409, 'Organization has no Stripe customer; complete a checkout first.', req.path, { requestId }));
        return;
      }
      const session = await this.stripe.createPortalSession({
        customerId: current.stripeCustomerId,
        returnUrl: `${this.webBaseUrl}/organizations/${encodeURIComponent(orgId)}`,
      });
      res.status(200).json(ApiResponse.success({ portalUrl: session.url }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to create org portal session', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create org portal session', req.path, requestId));
    }
  };
}
