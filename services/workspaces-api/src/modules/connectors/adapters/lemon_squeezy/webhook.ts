// WS-CONNECTORS Phase E — Lemon Squeezy inbound webhook helpers.
//
// Signature header `X-Signature: <hex-hmac>` where the HMAC is
// HMAC-SHA256(secret, rawBody). The event type is in the `X-Event-Name`
// header AND in payload.meta.event_name.

import { hmacSha256Hex, hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyLemonSqueezySignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, body);
  return hmacEqualsHex(expected, signatureHeader);
}

export function classifyLemonSqueezyEvent(eventName: string): { class: EventClass; reason: string } {
  switch (eventName) {
    case 'order_created':
    case 'order_refunded':
    case 'subscription_created':
    case 'subscription_payment_success':
    case 'subscription_payment_recovered':
      return { class: 'threshold', reason: 'revenue_event' };
    case 'subscription_cancelled':
    case 'subscription_payment_failed':
    case 'subscription_expired':
      return { class: 'threshold', reason: 'churn_or_dunning' };
    case 'license_key_created':
    case 'license_key_updated':
      return { class: 'routine', reason: 'license_event' };
    default:
      return { class: 'routine', reason: 'unmapped_event' };
  }
}
