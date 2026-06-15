// WS-CONNECTORS Phase E — Supabase Database / Edge Function webhook helpers.
//
// Supabase database-trigger webhooks include an `Authorization` bearer
// shared secret the operator configures per hook (no signing math —
// constant-time-compare the value). For Edge Functions / GoTrue webhooks
// the convention is `X-Webhook-Signature` HMAC-SHA256.

import { verifyHmacSha256Hex, hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifySupabaseSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  bearerHeader: string | undefined,
  signingSecret: string,
): boolean {
  if (!signingSecret) return false;
  if (signatureHeader) return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
  if (bearerHeader && bearerHeader.startsWith('Bearer ')) {
    const token = bearerHeader.slice(7);
    return hmacEqualsHex(signingSecret, token);
  }
  return false;
}

/** Supabase DB triggers: { type: 'INSERT'|'UPDATE'|'DELETE', table, schema, record, old_record } */
export function classifySupabaseEvent(payload: { type?: string; table?: string; record?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const t = payload.type ?? '';
  if (t === 'INSERT') return { class: 'mention', reason: `insert:${payload.table ?? '?'}` };
  if (t === 'DELETE') return { class: 'threshold', reason: `delete:${payload.table ?? '?'}` };
  if (t === 'UPDATE') return { class: 'routine', reason: `update:${payload.table ?? '?'}` };
  return { class: 'routine', reason: `unmapped:${t}` };
}
