// WS-CONNECTORS Phase E — Notion inbound webhook helpers.
//
// Header `X-Notion-Signature` is HMAC-SHA256 of the raw body keyed by the
// integration's signing secret (no `sha256=` prefix; bare hex).

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyNotionSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

/** Notion event types include page.created / page.updated / database.updated /
 *  comment.created. Comments + page-creation typically read as mentions. */
export function classifyNotionEvent(event: { type?: string }): { class: EventClass; reason: string } {
  switch (event.type) {
    case 'comment.created':
      return { class: 'mention', reason: 'comment_created' };
    case 'page.created':
      return { class: 'mention', reason: 'page_created' };
    case 'page.deleted':
    case 'database.deleted':
      return { class: 'threshold', reason: event.type };
    default:
      return { class: 'routine', reason: `unmapped:${event.type ?? '?'}` };
  }
}
