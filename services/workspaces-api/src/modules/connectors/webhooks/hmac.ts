// 🟢 DOMAIN — shared HMAC primitives for inbound webhook signature verification.
//
// Centralizes the constant-time-compare pattern + the parsing of the most
// common signature-header schemes Phase E connectors use. Each per-kind
// webhook.ts wraps these with the provider's specific header format +
// message-to-sign convention.
//
// Lifted into a separate module so the same verifier shows up under tests
// for every kind that uses it (HMAC-SHA256 over rawBody is the same math
// whether the header is X-Hub-Signature-256, Linear-Signature, X-Signature,
// or Webhook-Signature — only the parsing differs).

import { createHmac, timingSafeEqual } from 'node:crypto';

/** Constant-time hex string equality; safe against length-mismatch. */
export function hmacEqualsHex(expectedHex: string, providedHex: string): boolean {
  if (typeof expectedHex !== 'string' || typeof providedHex !== 'string') return false;
  if (expectedHex.length !== providedHex.length) return false;
  return timingSafeEqual(Buffer.from(expectedHex, 'utf8'), Buffer.from(providedHex, 'utf8'));
}

/** Constant-time base64 string equality. */
export function hmacEqualsBase64(expectedB64: string, providedB64: string): boolean {
  if (typeof expectedB64 !== 'string' || typeof providedB64 !== 'string') return false;
  if (expectedB64.length !== providedB64.length) return false;
  return timingSafeEqual(Buffer.from(expectedB64, 'utf8'), Buffer.from(providedB64, 'utf8'));
}

/** Compute HMAC-SHA256(secret, message) as lowercase hex. */
export function hmacSha256Hex(secret: string, message: string | Buffer): string {
  return createHmac('sha256', secret).update(message).digest('hex');
}

/** Compute HMAC-SHA256(secret, message) as base64. */
export function hmacSha256Base64(secret: string, message: string | Buffer): string {
  return createHmac('sha256', secret).update(message).digest('base64');
}

/** Compute HMAC-SHA1(secret, message) as base64 (Twilio convention). */
export function hmacSha1Base64(secret: string, message: string | Buffer): string {
  return createHmac('sha1', secret).update(message).digest('base64');
}

/** Compute HMAC-SHA1(secret, message) as lowercase hex (Intercom convention). */
export function hmacSha1Hex(secret: string, message: string | Buffer): string {
  return createHmac('sha1', secret).update(message).digest('hex');
}

/** Check that a Unix-seconds timestamp is within `freshnessSeconds` of `now`.
 *  Used as a replay-window guard for schemes that ship a timestamp alongside
 *  the signature (Stripe, Slack, Zapier, Paddle). */
export function isFresh(timestampSec: number, freshnessSeconds: number, nowMs: number): boolean {
  const nowSec = Math.floor(nowMs / 1000);
  return Math.abs(nowSec - timestampSec) <= freshnessSeconds;
}

/** Parse a "k1=v1,k2=v2" header into a Map. Used by Stripe / Paddle / Zapier. */
export function parseKvHeader(header: string, separator = ','): Map<string, string> {
  const out = new Map<string, string>();
  if (!header || typeof header !== 'string') return out;
  for (const pair of header.split(separator).map((p) => p.trim())) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

/** One-shot HMAC-SHA256 verifier: rawBody + provided hex signature + secret.
 *  The simplest convention shared by Notion / Linear / Mercury / Brex /
 *  Ramp / Revolut / Cloudflare / Supabase / WhatsApp(prefix-stripped) /
 *  Zendesk-hex / GoCardless / LemonSqueezy. */
export function verifyHmacSha256Hex(rawBody: string | Buffer, providedHex: string, secret: string): boolean {
  if (!providedHex || !secret) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  return hmacEqualsHex(hmacSha256Hex(secret, body), providedHex);
}

/** Base64 variant — Airtable + Zendesk-b64. */
export function verifyHmacSha256Base64(rawBody: string | Buffer, providedB64: string, secret: string): boolean {
  if (!providedB64 || !secret) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  return hmacEqualsBase64(hmacSha256Base64(secret, body), providedB64);
}

/** Strip an optional `<algo>=` prefix (e.g. `sha256=…`, `sha1=…`) from a
 *  signature header. Returns the bare signature, or the original string when
 *  no prefix matches. */
export function stripSigPrefix(header: string, allowedPrefixes: readonly string[]): string {
  for (const p of allowedPrefixes) {
    if (header.startsWith(p)) return header.slice(p.length);
  }
  return header;
}
