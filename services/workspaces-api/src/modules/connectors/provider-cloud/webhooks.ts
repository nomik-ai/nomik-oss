// 🟣 PROVIDER-CLOUD — simulated inbound webhook firing.
//
// Build a provider→us webhook with the correct per-provider signature so the
// REAL verifier (adapters/<kind>/webhook.ts, dispatched in webhooks/dispatcher.ts)
// accepts it. Stripe scheme implemented as the reference:
//   Stripe-Signature: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<rawBody>")
// (verified against adapters/stripe/webhook.ts:verifyStripeSignature). To deliver
// it, POST {rawBody, header} to the inbound route
// POST /webhooks/:workspaceId/:kind/:bindingId — see connectorRoutes.ts.

import { createHmac } from 'crypto';

/** Stripe-Signature header value for a raw body + signing secret at unix-sec t. */
export function stripeSignatureHeader(rawBody: string, signingSecret: string, tUnixSec: number): string {
  const v1 = createHmac('sha256', signingSecret).update(`${tUnixSec}.${rawBody}`).digest('hex');
  return `t=${tUnixSec},v1=${v1}`;
}

export interface SimulatedWebhook {
  readonly rawBody: string;
  readonly headerName: string;
  readonly headerValue: string;
}

/** Compose a signed Stripe webhook (header + raw body) ready to POST to the
 *  inbound endpoint. `event` is the Stripe event object (e.g. {type, data}). */
export function buildStripeWebhook(event: Record<string, unknown>, signingSecret: string, tUnixSec: number): SimulatedWebhook {
  const rawBody = JSON.stringify(event);
  return {
    rawBody,
    headerName: 'Stripe-Signature',
    headerValue: stripeSignatureHeader(rawBody, signingSecret, tUnixSec),
  };
}
