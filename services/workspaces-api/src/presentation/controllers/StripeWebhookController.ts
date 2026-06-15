// 🔴 PRESENTATION LAYER - WS9 StripeWebhookController.
//
// Stripe → us: subscription state changes, payment failures. NO JWT (Stripe has
// none); the signature header is the only authority. Mounted on a raw-body
// route so the signature can be verified against the EXACT bytes Stripe sent.
//
// Idempotency (Cleanup C1): pre-check stripe_event; if present → 200 deduped.
// Process the event; ONLY THEN record the event id. A failed process leaves no
// dedup row → Stripe retries → we reprocess (all ops are idempotent). Spec §8
// "always re-fetch from Stripe as source of truth" is honored by calling
// retrieveSubscription before reading any state.
//
// Persistence is wrapped in `runInWorkspace` so FORCEd RLS on
// billing.subscription is honored (the webhook resolves workspace_id from
// Stripe metadata FIRST, then binds the GUC).

import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BillingRepository, PlanId, SubscriptionStatus } from '../../domain/repositories/BillingRepository';
import type { OrgBillingRepository } from '../../domain/repositories/OrgBillingRepository';
import { StripeClient } from '@infrastructure/billing/StripeClient';
import { Ws3CapClient } from '@infrastructure/billing/Ws3CapClient';

export class StripeWebhookController {
  constructor(
    private readonly db: Database,
    private readonly billing: BillingRepository,
    private readonly orgBilling: OrgBillingRepository,
    private readonly stripe: StripeClient,
    private readonly ws3Cap: Ws3CapClient,
    private readonly logger: Logger
  ) {}

  // POST /webhooks/stripe (raw body, no JWT)
  async handleStripeWebhook(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    if (!this.stripe.isConfigured() || !this.stripe.isWebhookConfigured()) {
      // 503 → Stripe will retry once keys are wired.
      res.status(503).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/stripe-not-configured',
        title: 'Stripe webhook not configured',
        status: 503,
        instance: req.path,
      });
      return;
    }
    const signature = req.header('stripe-signature');
    if (!signature) {
      res.status(400).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/missing-signature',
        title: 'Missing stripe-signature header',
        status: 400,
        instance: req.path,
      });
      return;
    }
    // The EXACT bytes Stripe signed are captured into req.rawBody by express.json's verify hook
    // (server.ts `capturesRawBody`, which now whitelists /webhooks/stripe) — NOT req.body, which the
    // global JSON parser turns into a parsed OBJECT before this route runs. Verifying the signature
    // against that object always threw → every webhook 400'd → no paid plan ever activated
    // (DEEP-AUDIT-2026-06-15 §re-verify, FULLSTACK P0-1). Fall back to req.body only if it's already a
    // Buffer (belt-and-suspenders for any future express.raw mount).
    const rawBody = (req as { rawBody?: Buffer }).rawBody
      ?? (Buffer.isBuffer(req.body) ? (req.body as Buffer) : undefined);
    if (!rawBody) {
      this.logger.error('Stripe webhook: raw body unavailable (rawBody not captured) — cannot verify signature');
      res.status(400).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/missing-raw-body',
        title: 'Stripe webhook raw body unavailable',
        status: 400,
        instance: req.path,
      });
      return;
    }
    let event: any;
    try {
      event = this.stripe.verifyWebhook(rawBody, signature);
    } catch (err: any) {
      this.logger.warn('Stripe webhook signature verification failed', { error: err.message });
      res.status(400).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/bad-signature',
        title: 'Invalid Stripe signature',
        status: 400,
        instance: req.path,
      });
      return;
    }

    if (await this.billing.hasStripeEvent(event.id)) {
      this.logger.info('Stripe event already processed; skipping', { eventId: event.id, type: event.type });
      res.status(200).json({ received: true, deduped: true });
      return;
    }

    try {
      await this.processStripeEvent(event);
      await this.billing.recordStripeEvent(event.id, event.type);
      res.status(200).json({ received: true });
    } catch (error: any) {
      this.logger.error('Stripe webhook processing failed', {
        error: error.message, eventId: event.id, type: event.type, requestId,
      });
      // 500 → Stripe retries with backoff. No idempotency row recorded, so the
      // retry re-enters processing cleanly.
      res.status(500).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/webhook-processing-failed',
        title: 'Webhook processing failed',
        status: 500,
        instance: req.path,
      });
    }
  }

  // Event dispatcher — the subset relevant to the subscription state machine.
  // Always re-fetches the live subscription from Stripe per spec §8.
  private async processStripeEvent(event: any): Promise<void> {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const subscriptionId =
          event.data?.object?.id ?? event.data?.object?.subscription;
        if (!subscriptionId) {
          this.logger.warn('Subscription webhook missing subscription id', { eventId: event.id });
          return;
        }
        const sub = await this.stripe.retrieveSubscription(subscriptionId);
        const planId = resolvePlanIdFromMetadata(sub, this.logger);
        const status = mapStripeStatus(sub.status);
        // ORG subscription? Route to the org table (org_id is metadata, no RLS → no runInWorkspace, no
        // per-workspace WS3 cap). The webhook distinguishes by which subject key rides the metadata.
        const orgId = (sub.metadata as any)?.orgId ?? (event.data?.object?.metadata as any)?.orgId;
        if (orgId) {
          await this.orgBilling.upsertOrgSubscription({
            orgId,
            stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
            stripeSubscriptionId: sub.id,
            planId,
            status,
            currentPeriodStart: tsToDate(sub.current_period_start),
            currentPeriodEnd: tsToDate(sub.current_period_end),
            cancelAt: tsToDate(sub.cancel_at),
          });
          break;
        }
        const workspaceId =
          (sub.metadata as any)?.workspaceId ?? (event.data?.object?.metadata as any)?.workspaceId;
        if (!workspaceId) {
          this.logger.warn('Subscription webhook missing workspaceId/orgId metadata', {
            eventId: event.id, subscriptionId,
          });
          return;
        }
        // Bind the workspace RLS context for the FORCEd policies on
        // billing.subscription (migration 051).
        await this.db.runInWorkspace({ workspaceId }, async () => {
          await this.billing.upsertSubscription({
            workspaceId,
            stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
            stripeSubscriptionId: sub.id,
            planId,
            status,
            currentPeriodStart: tsToDate(sub.current_period_start),
            currentPeriodEnd: tsToDate(sub.current_period_end),
            cancelAt: tsToDate(sub.cancel_at),
          });
        });
        // WS3 cap sync — outside runInWorkspace (HTTP, not DB). Best-effort +
        // idempotent: a WS3 outage does NOT roll back the subscription update.
        const planRow = await this.billing.getPlan(planId);
        if (planRow) {
          await this.ws3Cap.setWorkspaceCap({
            workspaceId,
            limitUsd: status === 'canceled'
              ? 0 // post-downgrade safety: zero out the cap until next reconcile
              : planRow.entitlements.includedUsageUsd,
            reason: `plan:${planId} status:${status}`,
          });
        }
        break;
      }
      case 'invoice.payment_failed': {
        // PR4 dunning entrypoint. Stripe also emits subscription.updated with
        // status='past_due' on the same event — that branch above handles the
        // state transition (idempotent). Here we only log so a future WS8 hook
        // can fan out a soft alert (per spec §5D).
        this.logger.warn('invoice.payment_failed received — workspace entering dunning', {
          eventId: event.id,
          subscriptionId: event.data?.object?.subscription,
        });
        // TODO(WS8): emit notifications.billing.payment_failed once WS8 ships.
        break;
      }
      default:
        this.logger.info('Unhandled Stripe event type', { eventId: event.id, type: event.type });
    }
  }
}

// Helpers — module-local so the controller stays readable.

function mapStripeStatus(s: string): SubscriptionStatus {
  switch (s) {
    case 'active': return 'active';
    case 'trialing': return 'trialing';
    case 'past_due': return 'past_due';
    case 'canceled': return 'canceled';
    case 'unpaid': return 'past_due';
    default: return 'incomplete';
  }
}

function tsToDate(ts: number | null | undefined): Date | null {
  if (typeof ts !== 'number') return null;
  return new Date(ts * 1000);
}

function resolvePlanIdFromMetadata(sub: any, logger: Logger): PlanId {
  const raw = sub?.metadata?.planId;
  if (raw === 'free' || raw === 'pro' || raw === 'business' || raw === 'enterprise') return raw;
  logger.warn('Subscription has no planId metadata; defaulting to free', {
    subscriptionId: sub?.id,
  });
  return 'free';
}
