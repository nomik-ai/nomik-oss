// WS-CONNECTORS Phase E — GoCardless inbound webhook helpers.
//
// Signature header `Webhook-Signature: <hex-hmac>` where HMAC is
// HMAC-SHA256(secret, rawBody). Payload structure: { events: [{ id,
// resource_type, action, ... }] } — a single webhook can carry multiple
// events; the receiver should classify each.

import { hmacSha256Hex, hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyGocardlessSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, body);
  return hmacEqualsHex(expected, signatureHeader);
}

/** Classify a single GoCardless event ({resource_type, action}). The receiver
 *  iterates payload.events[] and calls this per event. */
export function classifyGocardlessEvent(event: { resource_type?: string; action?: string }): { class: EventClass; reason: string } {
  const rt = event.resource_type ?? '';
  const action = event.action ?? '';
  // Payment money-movers → threshold.
  if (rt === 'payments') {
    if (action === 'paid_out' || action === 'confirmed') return { class: 'threshold', reason: `payments.${action}` };
    if (action === 'failed' || action === 'cancelled' || action === 'chargeback_settled') {
      return { class: 'threshold', reason: `payments.${action}` };
    }
    return { class: 'routine', reason: `payments.${action}` };
  }
  if (rt === 'mandates') {
    if (action === 'cancelled' || action === 'failed' || action === 'expired') {
      return { class: 'threshold', reason: `mandates.${action}` };
    }
    return { class: 'routine', reason: `mandates.${action}` };
  }
  if (rt === 'subscriptions') {
    if (action === 'cancelled' || action === 'finished') {
      return { class: 'threshold', reason: `subscriptions.${action}` };
    }
    return { class: 'routine', reason: `subscriptions.${action}` };
  }
  if (rt === 'refunds') return { class: 'threshold', reason: `refunds.${action}` };
  return { class: 'routine', reason: `${rt}.${action}` };
}
