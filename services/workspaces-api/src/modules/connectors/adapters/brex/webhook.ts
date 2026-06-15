// WS-CONNECTORS Phase E — Brex inbound webhook helpers.
//
// Brex sends `Webhook-Signature` (HMAC-SHA256 hex) over the raw body.

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyBrexSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

/** Brex events: TRANSACTION_CREATED, CARD_CREATED, REIMBURSEMENT_*. */
export function classifyBrexEvent(payload: { event?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const e = payload.event ?? '';
  if (e === 'TRANSACTION_CREATED') {
    const amount = (payload.data as any)?.amount?.amount;
    // Threshold on any money-movement.
    if (typeof amount === 'number' && amount > 0) return { class: 'threshold', reason: 'transaction_created' };
    return { class: 'routine', reason: 'transaction_zero' };
  }
  if (e === 'REIMBURSEMENT_SUBMITTED' || e === 'REIMBURSEMENT_APPROVED') {
    return { class: 'approval', reason: e.toLowerCase() };
  }
  if (e === 'CARD_FROZEN') return { class: 'threshold', reason: 'card_frozen' };
  return { class: 'routine', reason: `unmapped:${e}` };
}
