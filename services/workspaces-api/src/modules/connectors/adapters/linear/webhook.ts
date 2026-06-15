// WS-CONNECTORS Phase E — Linear inbound webhook helpers.
//
// Header `Linear-Signature` is HMAC-SHA256(secret, rawBody) — bare hex.

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyLinearSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

export function classifyLinearEvent(payload: { type?: string; action?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const t = payload.type ?? '';
  const action = payload.action ?? '';
  // Mention on issue: assignee change to current user, or comment.
  if (t === 'Issue' && (action === 'create' || action === 'update')) {
    return { class: 'mention', reason: `issue.${action}` };
  }
  if (t === 'Comment' && action === 'create') return { class: 'mention', reason: 'comment_created' };
  // Cycle / project closed → threshold.
  if (t === 'Project' && action === 'update' && (payload.data as any)?.state === 'completed') {
    return { class: 'threshold', reason: 'project_completed' };
  }
  return { class: 'routine', reason: `unmapped:${t}.${action}` };
}
