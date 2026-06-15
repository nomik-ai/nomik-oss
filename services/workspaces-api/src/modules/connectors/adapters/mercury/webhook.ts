// WS-CONNECTORS Phase E — Mercury inbound webhook helpers.
//
// Header `X-Mercury-Webhook-Signature` — HMAC-SHA256(secret, rawBody) hex.

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyMercurySignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

/** Mercury event types: transaction.created / transaction.updated /
 *  payment_recipient.created. */
export function classifyMercuryEvent(payload: { event?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const e = payload.event ?? '';
  if (e === 'transaction.created' || e === 'transaction.updated') {
    const status = (payload.data as any)?.status;
    if (status === 'failed') return { class: 'threshold', reason: 'transaction_failed' };
    if (status === 'sent' || status === 'completed') return { class: 'threshold', reason: `transaction.${status}` };
    return { class: 'routine', reason: `transaction.${status ?? '?'}` };
  }
  return { class: 'routine', reason: `unmapped:${e}` };
}
