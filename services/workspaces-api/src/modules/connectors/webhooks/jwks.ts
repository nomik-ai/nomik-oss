// 🟢 DOMAIN — shared JWKS cache + cryptographic JWT verifier.
//
// Tier 2.1 — Google Workspace + Plaid both deliver JSON Web Tokens signed
// by a remote rotating key set. The provider publishes the public keys
// at a stable JWKS URL; we fetch + cache them and verify each incoming
// JWT against the matching key (by `kid`).
//
// We use `jose`'s `createRemoteJWKSet` which provides:
//   - in-memory TTL cache (10min default — re-fetches if a JWT's `kid`
//     misses; cooloff to prevent fetch storms)
//   - key rotation aware (re-fetches when a new kid is seen)
//   - exponential backoff on remote failures
//
// One JWKS instance is cached per URL at module scope so concurrent
// verifications across requests share the same key cache.

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

/** Module-level cache: URL → jose remote JWKS resolver. The resolver itself
 *  is a function; jose's internal cache lives inside the closure. */
const REMOTE_JWKS_CACHE = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getRemoteJwks(url: string): ReturnType<typeof createRemoteJWKSet> {
  const existing = REMOTE_JWKS_CACHE.get(url);
  if (existing) return existing;
  // jose defaults: cacheMaxAge=10min, cooldownDuration=30s, timeoutDuration=5s.
  // We don't override — the defaults are tuned for token verification.
  const jwks = createRemoteJWKSet(new URL(url));
  REMOTE_JWKS_CACHE.set(url, jwks);
  return jwks;
}

/** Test seam — let unit tests inject a custom local JWKS resolver so
 *  signature verification works against test-issued keys without hitting
 *  the real provider. Call with `null` to restore the default remote
 *  fetcher behaviour. */
export function __setJwksResolverForTests(
  url: string,
  resolver: ReturnType<typeof createRemoteJWKSet> | null,
): void {
  if (resolver === null) REMOTE_JWKS_CACHE.delete(url);
  else REMOTE_JWKS_CACHE.set(url, resolver);
}

export interface VerifyJwtOptions {
  /** JWKS endpoint (the provider's public-key URL). */
  jwksUrl: string;
  /** Expected `iss` claim (provider's issuer identifier). Multi-value
   *  arrays accepted (Google uses both `accounts.google.com` and
   *  `https://accounts.google.com`). */
  issuer: string | string[];
  /** Expected `aud` claim. */
  audience: string;
  /** Allowed clock-skew window in seconds. Defaults to jose's default (0). */
  clockToleranceSec?: number;
}

/** Verify a JWT cryptographically + assert standard claims. Returns the
 *  parsed payload on success; null on any verify or claim failure. Does
 *  NOT throw — callers expect a boolean-ish answer to gate the request. */
export async function verifyRemoteJwt(
  token: string,
  opts: VerifyJwtOptions,
): Promise<JWTPayload | null> {
  if (!token) return null;
  try {
    const jwks = getRemoteJwks(opts.jwksUrl);
    const { payload } = await jwtVerify(token, jwks, {
      issuer: opts.issuer,
      audience: opts.audience,
      clockTolerance: opts.clockToleranceSec ?? 0,
    });
    return payload;
  } catch {
    // Any of: JWKS fetch failed; key not found; signature invalid;
    // issuer/audience mismatch; exp/nbf out of window. All count as
    // "reject" for our purposes — the dispatcher turns this into a 401.
    return null;
  }
}
