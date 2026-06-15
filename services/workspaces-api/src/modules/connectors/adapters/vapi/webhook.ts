// WS-CONNECTORS Phase E — Vapi inbound webhook helpers.
//
// Vapi server-url events POST to the operator's URL with an
// `X-Vapi-Secret` shared-secret header (constant-time compare; no HMAC
// signature scheme as of 2026-05).

import { hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyVapiSignature(
  _rawBody: string | Buffer,
  sharedSecretHeader: string,
  configuredSecret: string,
): boolean {
  if (!sharedSecretHeader || !configuredSecret) return false;
  return hmacEqualsHex(configuredSecret, sharedSecretHeader);
}

/** Vapi message types: status-update / function-call / end-of-call-report /
 *  transcript / hang. */
export function classifyVapiEvent(payload: { message?: { type?: string; status?: string; endedReason?: string } }): { class: EventClass; reason: string } {
  const m = payload.message;
  if (!m) return { class: 'routine', reason: 'no_message' };
  const type = m.type ?? '';
  if (type === 'end-of-call-report') {
    if (m.endedReason === 'customer-ended-call' || m.endedReason === 'assistant-ended-call') {
      return { class: 'routine', reason: `call_ended:${m.endedReason}` };
    }
    return { class: 'threshold', reason: `call_ended:${m.endedReason ?? '?'}` };
  }
  if (type === 'status-update' && m.status === 'failed') return { class: 'threshold', reason: 'call_failed' };
  if (type === 'function-call') return { class: 'mention', reason: 'function_call_request' };
  if (type === 'transcript') return { class: 'routine', reason: 'transcript_chunk' };
  return { class: 'routine', reason: `unmapped:${type}` };
}
