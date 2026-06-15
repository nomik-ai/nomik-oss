// HMAC-signed, single-use OAuth state token + Redis nonce store.
//
// Two layers, used together by SSO / connector OAuth flows:
//
//   1) HMAC envelope (pure crypto — no I/O). Generic over payload <P>.
//      Wire format (single base64url string, dot-separated payload.signature):
//        payload   = base64url(JSON({ ...P, nonce, exp }))
//        signature = base64url(HMAC-SHA256(payload, secret))
//      Tampered / expired tokens → verifyState returns null. Constant-time
//      signature compare via timingSafeEqual.
//
//   2) Redis single-use nonce. `/start` calls `reserveNonce(nonce, ttl)`
//      which does SET-NX; `/callback` calls `consumeNonce(nonce)` which does
//      GETDEL. Replay → callback misses the key → reject. Both throw
//      `STATE_STORE_UNAVAILABLE` on Redis outage — callers fail-CLOSED.
//      Single-use enforcement is **opt-in**: connectors-api keeps its 2025
//      "signature + TTL only" behavior by skipping reserve/consume; the SSO
//      callback opts in.
//
// Lifted from services/workspaces-api/src/modules/connectors/oauthState.ts.
// The connectors consumer continues to load its own
// CONNECTORS_OAUTH_STATE_SECRET. SSO loads SSO_OAUTH_STATE_SECRET. **No
// shared secret.** Per WS-SSO-V1-GOOGLE-GITHUB.md D-SSO-V1-8.

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type Redis from 'ioredis';
import { createRedisClient } from '../redis/createRedisClient';

const TTL_MS_DEFAULT = 5 * 60 * 1000;
const NONCE_KEY_PREFIX = 'oauth:nonce:';

/** A minted + signed OAuth state token. `token` rides the wire to the IdP;
 *  `payload` is the canonical view of what was sealed (so the caller can read
 *  the nonce without re-decoding). */
export interface SignedState<P> {
  token: string;
  payload: P & { nonce: string; exp: number };
}

/** Resolve an env-named secret into a Buffer suitable for HMAC. Production
 *  refuses to start without a ≥32-char secret; dev/test gets a deterministic
 *  fallback derived from the env name so each consumer's tokens don't collide
 *  across helpers. */
export function loadOAuthSecret(envName: string): Buffer {
  const raw = process.env[envName];
  if (raw && raw.length >= 32) return Buffer.from(raw, 'utf8');
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      `${envName} must be set (≥32 chars) in production — OAuth state HMAC anchor`,
    );
  }
  // Per-env-name deterministic fallback. Sliced to 64 bytes so two helpers
  // configured against different env names get distinct buffers without ever
  // accidentally aliasing the production secret.
  const seed = `agentworkspace-dev-${envName.toLowerCase()}-padding-zzz`;
  const buf = Buffer.alloc(64);
  Buffer.from(seed, 'utf8').copy(buf);
  return buf;
}

function b64u(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

/** Mint a signed state token. The result is opaque to the OAuth provider —
 *  we just need it back unchanged on the callback. */
export function mintState<P extends object>(
  payload: P,
  opts: { secret: Buffer; ttlMs?: number; nonce?: string },
): SignedState<P> {
  const nonce = opts.nonce ?? randomBytes(16).toString('hex');
  const exp = Date.now() + (opts.ttlMs ?? TTL_MS_DEFAULT);
  const sealed = { ...payload, nonce, exp } as P & { nonce: string; exp: number };
  const payloadB64 = b64u(Buffer.from(JSON.stringify(sealed), 'utf8'));
  const sig = createHmac('sha256', opts.secret).update(payloadB64).digest();
  return { token: `${payloadB64}.${b64u(sig)}`, payload: sealed };
}

/** Verify a state token. Returns the sealed payload on success or null on ANY
 *  failure (signature mismatch, tampered payload, expired, malformed). */
export function verifyState<P extends object = Record<string, unknown>>(
  token: string,
  opts: { secret: Buffer },
): (P & { nonce: string; exp: number }) | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sigB64] = token.split('.');
  if (!payloadB64 || !sigB64) return null;
  let providedSig: Buffer;
  let expectedSig: Buffer;
  try {
    providedSig = b64uDecode(sigB64);
    expectedSig = createHmac('sha256', opts.secret).update(payloadB64).digest();
  } catch {
    return null;
  }
  if (providedSig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(providedSig, expectedSig)) return null;
  let parsed: P & { nonce: string; exp: number };
  try {
    parsed = JSON.parse(b64uDecode(payloadB64).toString('utf8'));
  } catch {
    return null;
  }
  if (typeof (parsed as any).nonce !== 'string' || typeof (parsed as any).exp !== 'number') {
    return null;
  }
  if (parsed.exp < Date.now()) return null;
  return parsed;
}

// ────────────────────────────────────────────────────────────────────────────
// Redis nonce store — opt-in single-use enforcement.
// ────────────────────────────────────────────────────────────────────────────

let nonceClient: Redis | null = null;
let nonceClientAttempted = false;
let lastNonceClientError: Error | null = null;

function getNonceClient(): Redis | null {
  if (process.env.REDIS_DENYLIST_DISABLED === 'true') return null;
  if (!nonceClient && !nonceClientAttempted) {
    nonceClientAttempted = true;
    try {
      // Shares the denylist's master switch — staging/CI flip one env to opt
      // out of every Redis-backed gate (denylist + nonce store). The factory
      // returns null when the env is set; getNonceClient surfaces null →
      // reserveNonce/consumeNonce throw STATE_STORE_UNAVAILABLE (fail-CLOSED).
      nonceClient = createRedisClient({
        purpose: 'oauth-nonce',
        disabledEnvVar: 'REDIS_DENYLIST_DISABLED',
      });
      if (nonceClient) {
        nonceClient.on('error', (err) => {
          lastNonceClientError = err;
        });
      }
    } catch (err) {
      lastNonceClientError = err as Error;
      nonceClient = null;
    }
  }
  return nonceClient;
}

/** Test hook — resets the cached client + flags so a test can pre-set
 *  REDIS_DENYLIST_DISABLED and exercise the fail-CLOSED branch. */
export function __resetNonceClient(): void {
  if (nonceClient) nonceClient.disconnect();
  nonceClient = null;
  nonceClientAttempted = false;
  lastNonceClientError = null;
}

/** SET-NX the nonce so a concurrent or replayed `/start` for the same nonce
 *  is rejected. Throws `STATE_STORE_UNAVAILABLE` if Redis is unreachable
 *  (caller surfaces the matching error code per `IDENTITY-UNIFICATION.md`).
 *  Returns true if reserved; false if the key already existed (extremely
 *  rare — implies a nonce collision or a duplicate `/start`). */
export async function reserveNonce(nonce: string, ttlSeconds: number): Promise<boolean> {
  if (!nonce) throw new Error('STATE_STORE_UNAVAILABLE');
  const c = getNonceClient();
  if (!c) {
    const e = new Error('STATE_STORE_UNAVAILABLE');
    (e as any).code = 'STATE_STORE_UNAVAILABLE';
    throw e;
  }
  try {
    const r = await c.set(
      `${NONCE_KEY_PREFIX}${nonce}`,
      '1',
      'EX',
      Math.max(1, Math.floor(ttlSeconds)),
      'NX',
    );
    return r === 'OK';
  } catch (err: any) {
    const e = new Error('STATE_STORE_UNAVAILABLE');
    (e as any).code = 'STATE_STORE_UNAVAILABLE';
    (e as any).cause = err;
    throw e;
  }
}

/** Atomically consume the nonce: returns it from Redis and deletes the key
 *  in one operation (GETDEL). The first caller wins; every replay returns
 *  false → caller responds 400 `OAUTH_STATE_INVALID`. Throws
 *  `STATE_STORE_UNAVAILABLE` on Redis outage. */
export async function consumeNonce(nonce: string): Promise<boolean> {
  if (!nonce) return false;
  const c = getNonceClient();
  if (!c) {
    const e = new Error('STATE_STORE_UNAVAILABLE');
    (e as any).code = 'STATE_STORE_UNAVAILABLE';
    throw e;
  }
  try {
    // ioredis exposes `getdel` (lowercase); some legacy versions need `call`.
    const r = typeof (c as any).getdel === 'function'
      ? await (c as any).getdel(`${NONCE_KEY_PREFIX}${nonce}`)
      : await c.call('GETDEL', `${NONCE_KEY_PREFIX}${nonce}`);
    return r !== null;
  } catch (err: any) {
    const e = new Error('STATE_STORE_UNAVAILABLE');
    (e as any).code = 'STATE_STORE_UNAVAILABLE';
    (e as any).cause = err;
    throw e;
  }
}
