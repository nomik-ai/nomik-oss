// WS-CONNECTORS Phase E — Intercom inbound webhook helpers.
//
// Intercom uses `X-Hub-Signature` (legacy sha1) prefixed with `sha1=`.
// Per Intercom docs we keep SHA-1 for compatibility; secret is the
// integration's client-secret.

import { hmacSha1Hex, hmacEqualsHex, stripSigPrefix } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyIntercomSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const provided = stripSigPrefix(signatureHeader, ['sha1=']);
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha1Hex(signingSecret, body);
  return hmacEqualsHex(expected, provided);
}

/** Intercom topics: conversation.user.created / conversation.admin.replied /
 *  conversation.user.replied / contact.created / etc. */
export function classifyIntercomEvent(payload: { topic?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const topic = payload.topic ?? '';
  if (topic === 'conversation.user.created' || topic === 'conversation.user.replied') {
    return { class: 'mention', reason: topic };
  }
  if (topic === 'contact.created') return { class: 'mention', reason: 'new_contact' };
  if (topic === 'conversation.admin.assigned') return { class: 'mention', reason: 'assigned_to_admin' };
  return { class: 'routine', reason: `unmapped:${topic}` };
}
