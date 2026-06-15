// WS-CONNECTORS-SDK — Stripe SDK client helper.
//
// `stripe` SDK uses its own HTTP layer (not globalThis.fetch). Same factory-
// injection seam as Slack so tests can mock the SDK directly without
// pulling in axios-mock-adapter / nock.

import Stripe from 'stripe';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
  stripe_user_id?: string; // Stripe Connect — connected account id
}

export interface StripeClientHandle {
  client: Stripe;
  /** Stripe-Account header value for the per-call request options. Empty
   *  when the binding isn't a Stripe Connect OAuth + applies on the platform
   *  account directly. */
  connectedAccountId: string | undefined;
}

export type StripeClientFactory = (token: string, connectedAccountId?: string) => StripeClientHandle;

let factory: StripeClientFactory = (token) => ({
  client: new Stripe(token, { apiVersion: '2025-09-30.clover' as Stripe.LatestApiVersion }),
  connectedAccountId: undefined,
});

/** Test seam — pass null to restore the production factory. */
export function __setStripeClientFactory(f: StripeClientFactory | null): void {
  factory = f ?? ((token) => ({
    client: new Stripe(token, { apiVersion: '2025-09-30.clover' as Stripe.LatestApiVersion }),
    connectedAccountId: undefined,
  }));
}

export function getStripeClient(ctx: ConnectorActionContext): StripeClientHandle {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  let connectedAccountId: string | undefined;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) {
    token = cred.access_token;
    connectedAccountId = cred.stripe_user_id;
  } else if (typeof cred === 'string' && cred) {
    token = cred;
  } else {
    throw new Error('stripe: missing access_token in binding credential');
  }
  const handle = factory(token, connectedAccountId);
  // The factory may not propagate the connectedAccountId; ensure it's set.
  return { client: handle.client, connectedAccountId: handle.connectedAccountId ?? connectedAccountId };
}

/** Request-options helper — sets stripeAccount header when present so the
 *  call routes to the connected account (Stripe Connect platform pattern). */
export function reqOpts(handle: StripeClientHandle): Stripe.RequestOptions {
  return handle.connectedAccountId ? { stripeAccount: handle.connectedAccountId } : {};
}
