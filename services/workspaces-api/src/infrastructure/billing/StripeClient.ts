// 🟡 INFRASTRUCTURE LAYER - WS9 PR2: Stripe SDK wrapper.
//
// Thin wrapper around the Stripe Node SDK exposing only the surface WS9 needs
// (checkout, customer portal, subscription read, webhook signature verify). The
// rest of the SDK is reachable via the underlying `client` if a future feature
// needs it.
//
// Dev/local-dev posture: when STRIPE_SECRET_KEY is unset, isConfigured returns
// false. Callers MUST check this and return 503 ("Stripe not configured") rather
// than calling methods that would throw on a missing client. This keeps the
// service runnable in dev without Stripe keys (matches the CLAUDE.md "dev not
// prod" stance) while routing real upgrades through the SDK in staging/prod.
//
// Why Stripe handles card data: PCI scope minimization per spec §9. We NEVER
// store a PAN; Stripe Checkout/Portal handle the card UI server-side.

import Stripe from 'stripe';
import { appEnv } from '../config/environment';
import type { PlanId } from '@domain/repositories/BillingRepository';

export interface CheckoutSessionParams {
  // The billing SUBJECT — exactly one of workspaceId / orgId. The webhook routes on whichever rides the
  // metadata (workspace → upsertSubscription, org → upsertOrgSubscription).
  workspaceId?: string;
  orgId?: string;
  planId: PlanId;
  stripePriceId: string;
  successUrl: string;
  cancelUrl: string;
  customerId?: string | null;
  customerEmail?: string;
}

export interface PortalSessionParams {
  customerId: string;
  returnUrl: string;
}

export class StripeClient {
  private readonly client: Stripe | null;
  private readonly webhookSecret: string | null;

  constructor(secretKey?: string, webhookSecret?: string) {
    const key = secretKey ?? appEnv.stripe.secretKey;
    // Let the SDK default its `apiVersion` to whatever matches the version in
    // package.json — avoids the `as any` cast and pins the contract to the
    // installed SDK (bump SDK = bump API version, in one place).
    this.client = key ? new Stripe(key) : null;
    this.webhookSecret = webhookSecret ?? appEnv.stripe.webhookSecret;
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  isWebhookConfigured(): boolean {
    return this.webhookSecret !== null;
  }

  // Open a Stripe-hosted Checkout for a subscription. Returns the redirect URL.
  // Embeds the workspaceId in metadata + client_reference_id so the webhook (and
  // a Portal-driven flow) can map back to the workspace without trusting any
  // client-asserted state.
  async createCheckoutSession(params: CheckoutSessionParams): Promise<{ url: string; id: string }> {
    if (!this.client) throw new Error('Stripe is not configured');
    // Exactly one subject; its key rides the metadata so the webhook routes to the right upsert.
    const subjectId = params.orgId ?? params.workspaceId;
    if (!subjectId) throw new Error('createCheckoutSession needs a workspaceId or orgId');
    const metadata: Record<string, string> = { planId: params.planId };
    if (params.orgId) metadata.orgId = params.orgId; else metadata.workspaceId = params.workspaceId!;
    const session = await this.client.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: params.stripePriceId, quantity: 1 }],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      client_reference_id: subjectId,
      customer: params.customerId ?? undefined,
      customer_email: params.customerId ? undefined : params.customerEmail,
      metadata,
      subscription_data: { metadata },
    });
    if (!session.url) throw new Error('Stripe Checkout did not return a URL');
    return { url: session.url, id: session.id };
  }

  // Stripe Customer Portal — Stripe-hosted UI for the customer to update card,
  // change plan, cancel. Subscription changes come back via webhooks.
  async createPortalSession(params: PortalSessionParams): Promise<{ url: string }> {
    if (!this.client) throw new Error('Stripe is not configured');
    const session = await this.client.billingPortal.sessions.create({
      customer: params.customerId,
      return_url: params.returnUrl,
    });
    return { url: session.url };
  }

  // Re-fetch a subscription as the source of truth. The webhook handler calls
  // this on every event instead of trusting the event body to defend against
  // out-of-order/replay (spec §8 "always re-fetch from Stripe").
  async retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
    if (!this.client) throw new Error('Stripe is not configured');
    return this.client.subscriptions.retrieve(subscriptionId);
  }

  // Verify a webhook signature against the raw body. THROWS if invalid — caller
  // catches and 400s. Required for production safety (anyone can POST JSON to
  // /webhooks/stripe; the signature is the only thing proving Stripe sent it).
  verifyWebhook(rawBody: Buffer | string, signatureHeader: string): Stripe.Event {
    if (!this.client) throw new Error('Stripe is not configured');
    if (!this.webhookSecret) throw new Error('Stripe webhook secret not configured');
    return this.client.webhooks.constructEvent(rawBody, signatureHeader, this.webhookSecret);
  }
}
