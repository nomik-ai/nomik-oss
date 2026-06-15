// WS-CONNECTORS Phase E — Ramp inbound webhook helpers.
//
// Header `X-Ramp-Webhook-Signature` HMAC-SHA256 hex of rawBody.

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyRampSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

/** Ramp events: transaction.created, transaction.updated, card.created,
 *  bill.payment_initiated, bill.payment_completed, reimbursement.submitted. */
export function classifyRampEvent(payload: { event_type?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const e = payload.event_type ?? '';
  if (e === 'transaction.created' || e === 'transaction.updated') {
    return { class: 'threshold', reason: e };
  }
  if (e === 'bill.payment_completed' || e === 'bill.payment_failed') {
    return { class: 'threshold', reason: e };
  }
  if (e === 'reimbursement.submitted') return { class: 'approval', reason: 'reimbursement_pending' };
  if (e === 'card.created') return { class: 'routine', reason: 'card_created' };
  return { class: 'routine', reason: `unmapped:${e}` };
}
