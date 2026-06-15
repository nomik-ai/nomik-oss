// WS-CONNECTORS Phase E + Tier 2.3 — Plaid inbound webhook helpers.
//
// Plaid uses `Plaid-Verification` — a JWS over the request body keyed by an
// asymmetric key fetched from /webhook_verification_key/get. Tier 2.3 (this
// commit) replaces the previous structural-only check with cryptographic
// verification:
//
//   1. Parse JWS header to extract `kid`.
//   2. Verify the JWS signature against Plaid's key endpoint (JWKS shape
//      synthesized by hitting /webhook_verification_key/get?key_id=<kid>).
//   3. Validate the `request_body_sha256` claim against the actual body
//      digest (Plaid's documented integrity check — defends against a
//      replayed JWS with a swapped body).
//   4. Validate the `iat` (issued-at) claim is within the freshness window
//      (default 5 minutes — same as Stripe).
//
// Plaid's key endpoint isn't a public JWKS — it returns one key per kid
// when queried. We adapt with a small custom resolver that proxies into
// jose's verifier, keyed by kid + cached for 1h (keys rotate rarely).

import { createHash } from 'node:crypto';
import { importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';
import type { EventClass } from '@nomik/platform/events';
import { liveEnv } from '../../../../infrastructure/config/environment';

const PLAID_KEY_ENDPOINT = 'https://production.plaid.com/webhook_verification_key/get';
const PLAID_FRESHNESS_SEC = 5 * 60;

interface CachedKey {
  /** jose-imported key object — usable directly in jwtVerify. */
  key: Awaited<ReturnType<typeof importJWK>>;
  /** Cached until this timestamp (epoch ms). */
  expiresAt: number;
}

const KEY_CACHE = new Map<string, CachedKey>();
const KEY_TTL_MS = 60 * 60 * 1000; // 1h

interface PlaidVerifyOptions {
  /** Override the Plaid environment's key endpoint. Defaults to production. */
  keyEndpoint?: string;
  /** PLAID_CLIENT_ID / PLAID_SECRET — required by the key endpoint. */
  clientId?: string;
  clientSecret?: string;
  /** Override the freshness window (tests). */
  freshnessSeconds?: number;
  /** Test seam — replace the default fetcher (e.g. to mock the key endpoint). */
  fetchImpl?: typeof fetch;
  /** Test seam — override `now()` for clock-skew tests. */
  now?: () => number;
}

/** Test seam — wipe the in-memory key cache between unit cases. */
export function __clearPlaidKeyCacheForTests(): void {
  KEY_CACHE.clear();
}

async function fetchPlaidKey(kid: string, opts: PlaidVerifyOptions): Promise<CachedKey | null> {
  const cached = KEY_CACHE.get(kid);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const fetcher = opts.fetchImpl ?? fetch;
  const endpoint = opts.keyEndpoint ?? PLAID_KEY_ENDPOINT;
  const clientId = opts.clientId ?? liveEnv.plaidClientId() ?? '';
  const secret = opts.clientSecret ?? liveEnv.plaidSecret() ?? '';
  if (!clientId || !secret) return null;
  try {
    const r = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, secret, key_id: kid }),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { key?: JWK };
    if (!body.key) return null;
    const key = await importJWK(body.key, 'ES256');
    const entry: CachedKey = { key, expiresAt: Date.now() + KEY_TTL_MS };
    KEY_CACHE.set(kid, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function verifyPlaidSignature(
  rawBody: string | Buffer,
  jwsHeader: string,
  opts: PlaidVerifyOptions = {},
): Promise<boolean> {
  if (!jwsHeader) return false;
  const parts = jwsHeader.split('.');
  if (parts.length !== 3) return false;

  // 1) Parse JWS header to extract kid.
  let header: { alg?: string; kid?: string; typ?: string };
  try {
    header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
  } catch { return false; }
  if (header.alg !== 'ES256' || !header.kid) return false;

  // 2) Resolve + cache the verification key.
  const cached = await fetchPlaidKey(header.kid, opts);
  if (!cached) return false;

  // 3) Verify the JWS signature cryptographically.
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(jwsHeader, cached.key, {
      algorithms: ['ES256'],
    });
    payload = verified.payload;
  } catch {
    return false;
  }

  // 4) Validate request_body_sha256 claim matches actual body.
  const claimedHash = (payload as { request_body_sha256?: string }).request_body_sha256;
  if (typeof claimedHash !== 'string') return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const actualHash = createHash('sha256').update(body).digest('hex');
  if (actualHash !== claimedHash) return false;

  // 5) Validate iat is within the freshness window — defends against
  //    replay of an old (but otherwise valid) JWS.
  const iat = typeof payload.iat === 'number' ? payload.iat : 0;
  if (iat === 0) return false;
  const now = (opts.now ?? Date.now)();
  const ageSec = Math.floor(now / 1000) - iat;
  const window = opts.freshnessSeconds ?? PLAID_FRESHNESS_SEC;
  if (ageSec > window) return false;

  return true;
}

/** Plaid webhook types are dotted: TRANSACTIONS.SYNC_UPDATES_AVAILABLE,
 *  TRANSACTIONS.DEFAULT_UPDATE, ITEM.ERROR, ITEM.PENDING_EXPIRATION,
 *  HOLDINGS.DEFAULT_UPDATE, AUTH.AUTOMATICALLY_VERIFIED. */
export function classifyPlaidEvent(payload: { webhook_type?: string; webhook_code?: string; error?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const type = payload.webhook_type ?? '';
  const code = payload.webhook_code ?? '';
  if (type === 'TRANSACTIONS') {
    if (code === 'SYNC_UPDATES_AVAILABLE') return { class: 'routine', reason: 'sync_due' };
    if (code === 'DEFAULT_UPDATE' || code === 'HISTORICAL_UPDATE') return { class: 'routine', reason: code.toLowerCase() };
    if (code === 'TRANSACTIONS_REMOVED') return { class: 'threshold', reason: 'transactions_removed' };
  }
  if (type === 'ITEM') {
    if (code === 'ERROR') return { class: 'threshold', reason: 'item_error' };
    if (code === 'PENDING_EXPIRATION') return { class: 'threshold', reason: 'item_pending_expiration' };
    if (code === 'NEW_ACCOUNTS_AVAILABLE') return { class: 'mention', reason: 'new_accounts_available' };
  }
  if (type === 'AUTH' && code === 'AUTOMATICALLY_VERIFIED') return { class: 'routine', reason: 'auth_verified' };
  return { class: 'routine', reason: `unmapped:${type}.${code}` };
}
