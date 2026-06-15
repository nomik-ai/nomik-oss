// WS-CONNECTORS Phase E — Stripe inbound webhook helpers.
//
// Signature header `Stripe-Signature: t=<unix>,v1=<hex-hmac>` where the HMAC
// is HMAC-SHA256(secret, `<t>.<rawBody>`). v0 (legacy) is rejected.

import { hmacSha256Hex, hmacEqualsHex, isFresh, parseKvHeader } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyStripeSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const parts = parseKvHeader(signatureHeader);
  const t = parts.get('t');
  const v1 = parts.get('v1');
  if (!t || !v1 || !/^\d+$/.test(t)) return false;
  const ts = Number(t);
  if (!isFresh(ts, opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, `${ts}.${body}`);
  return hmacEqualsHex(expected, v1);
}

/** Classify a Stripe event-type into one of the platform's 4 EventClass values.
 *  Maps the most common Stripe events; unknown → routine. The coarse `reason`
 *  collapses many Stripe events into one business class (e.g. payment_failed +
 *  subscription.deleted → 'dunning_or_churn'), so `sourceEvent` carries the RAW
 *  Stripe event name (e.g. 'invoice.payment_failed') for precise workflow-trigger
 *  matching. */
export function classifyStripeEvent(eventType: string, payload?: Record<string, unknown>): { class: EventClass; reason: string; sourceEvent?: string } {
  void payload;
  const base = ((): { class: EventClass; reason: string } => {
    switch (eventType) {
      case 'charge.succeeded':
      case 'payment_intent.succeeded':
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
        return { class: 'threshold', reason: 'revenue_event' };
      case 'invoice.payment_failed':
      case 'charge.failed':
      case 'payment_intent.payment_failed':
      case 'customer.subscription.deleted':
        return { class: 'threshold', reason: 'dunning_or_churn' };
      case 'customer.subscription.trial_will_end':
        return { class: 'threshold', reason: 'trial_ending' };
      case 'charge.dispute.created':
      case 'radar.early_fraud_warning.created':
        return { class: 'approval', reason: 'fraud_or_dispute_requires_review' };
      default:
        return { class: 'routine', reason: 'default' };
    }
  })();
  return eventType ? { ...base, sourceEvent: eventType } : base;
}
