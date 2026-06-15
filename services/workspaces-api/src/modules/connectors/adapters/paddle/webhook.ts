// WS-CONNECTORS Phase E — Paddle Billing v2 inbound webhook helpers.
//
// Signature header `Paddle-Signature: ts=<unix>;h1=<hex-hmac>` where the
// HMAC is HMAC-SHA256(secret, `<ts>:<rawBody>`). Note the SEMICOLON delim
// (not comma like Stripe). 5-minute replay window.

import { hmacSha256Hex, hmacEqualsHex, isFresh, parseKvHeader } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyPaddleSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const parts = parseKvHeader(signatureHeader, ';');
  const ts = parts.get('ts');
  const h1 = parts.get('h1');
  if (!ts || !h1 || !/^\d+$/.test(ts)) return false;
  const t = Number(ts);
  if (!isFresh(t, opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, `${t}:${body}`);
  return hmacEqualsHex(expected, h1);
}

export function classifyPaddleEvent(eventType: string): { class: EventClass; reason: string } {
  switch (eventType) {
    case 'transaction.completed':
    case 'transaction.paid':
    case 'subscription.activated':
    case 'subscription.created':
      return { class: 'threshold', reason: 'revenue_event' };
    case 'transaction.payment_failed':
    case 'subscription.canceled':
    case 'subscription.past_due':
      return { class: 'threshold', reason: 'churn_or_dunning' };
    case 'subscription.trialing':
    case 'subscription.paused':
      return { class: 'routine', reason: 'lifecycle' };
    default:
      return { class: 'routine', reason: 'unmapped_event' };
  }
}
