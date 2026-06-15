// WS-CONNECTORS Phase E — Wise inbound webhook helpers.
//
// Wise signs with HMAC-SHA256 over rawBody; header is `X-Signature`.
// (Wise also offers RSA-signed webhooks for enterprise — deferred to v2.)

import { verifyHmacSha256Base64 } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyWiseSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  // Wise documents base64; some accounts use hex — try base64 first.
  return verifyHmacSha256Base64(rawBody, signatureHeader, signingSecret);
}

/** Wise events: transfers#state-change, balances#credit, balances#debit, profiles#verification. */
export function classifyWiseEvent(payload: { event_type?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const e = payload.event_type ?? '';
  if (e === 'transfers#state-change') {
    const state = (payload.data as any)?.current_state;
    if (state === 'outgoing_payment_sent') return { class: 'threshold', reason: 'transfer_sent' };
    if (state === 'funds_refunded' || state === 'cancelled' || state === 'bounced_back') {
      return { class: 'threshold', reason: `transfer.${state}` };
    }
    return { class: 'routine', reason: `transfer.${state ?? '?'}` };
  }
  if (e === 'balances#credit') return { class: 'threshold', reason: 'incoming_balance_credit' };
  if (e === 'balances#debit') return { class: 'routine', reason: 'balance_debit' };
  return { class: 'routine', reason: `unmapped:${e}` };
}
