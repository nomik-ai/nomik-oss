// WS-CONNECTORS Phase E — Zendesk inbound webhook helpers.
//
// Header `X-Zendesk-Webhook-Signature-256` is HMAC-SHA256(secret,
// timestamp + rawBody) base64. Timestamp arrives in
// `X-Zendesk-Webhook-Signature-Timestamp`. (Legacy v1 SHA-1 omitted.)

import { hmacSha256Base64, hmacEqualsBase64, isFresh } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyZendeskSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  timestampHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !timestampHeader || !signingSecret) return false;
  // Zendesk's timestamp is ISO 8601; convert to seconds for replay check.
  const tsMs = Date.parse(timestampHeader);
  if (!Number.isFinite(tsMs)) return false;
  if (!isFresh(Math.floor(tsMs / 1000), opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Base64(signingSecret, timestampHeader + body);
  return hmacEqualsBase64(expected, signatureHeader);
}

export function classifyZendeskEvent(payload: { type?: string; detail?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const t = payload.type ?? '';
  if (t === 'zen:event-type:ticket.created') return { class: 'mention', reason: 'new_ticket' };
  if (t === 'zen:event-type:ticket.priority_changed' && (payload.detail as any)?.priority === 'urgent') {
    return { class: 'threshold', reason: 'ticket_urgent' };
  }
  if (t === 'zen:event-type:ticket.status_changed' && (payload.detail as any)?.status === 'solved') {
    return { class: 'threshold', reason: 'ticket_solved' };
  }
  if (t === 'zen:event-type:ticket.comment_added') return { class: 'mention', reason: 'new_comment' };
  return { class: 'routine', reason: `unmapped:${t}` };
}
