// WS-ISO PR6 — JWKS key set client. Companion to `auth.jwt_keys` + the
// `/.well-known/jwks.json` endpoint that accounts-api now publishes (commit
// e1c7f2f). Verifiers pass an instance of this class to `verifyJwt(opts.keySet)`;
// the class fetches + caches the JWKS, converts each JWK to a PEM, and resolves
// a verifying key by the token's `kid` JWS header.
//
// Cache strategy:
//   - Fetch once on first lookup; populate Map<kid, PEM>.
//   - Soft TTL (default 5min): a stale-but-present cache serves immediately;
//     a background refresh fires non-blocking.
//   - Hard MISS on an unknown kid forces a synchronous re-fetch (rotation
//     just landed; we want the new key NOW, not in 5min).
//   - We dedup concurrent in-flight fetches via a single `fetchPromise`.
//
// Failure mode: on fetch error we keep the existing cache (don't poison it)
// and let the caller's verify proceed; if there was no prior cache, getKey()
// returns null and the token is rejected. CACHE NEVER FALLS BACK to static
// env PEMs — that would defeat the rotation guarantee.

import { createPublicKey } from 'node:crypto';

export interface JwksKeySetOptions {
  /** Required. The JWKS discovery URL (e.g. http://accounts-api:3101/.well-known/jwks.json). */
  url: string;
  /** Soft TTL — after this, the next lookup triggers a background refresh.
   *  Default 5 minutes. */
  ttlMs?: number;
  /** Minimum interval between refresh attempts so a flood of miss-by-kid
   *  lookups doesn't hammer the issuer. Default 1 second. */
  minRefetchMs?: number;
  /** Override for tests. Defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
}

interface Jwk {
  kid: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  // (RSA only; EC keys would have `crv` + `x` + `y` — not used yet but extend if needed.)
}

interface JwksDoc {
  keys: Jwk[];
}

export class JwksKeySet {
  private readonly url: string;
  private readonly ttlMs: number;
  private readonly minRefetchMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private keys = new Map<string, string>();         // kid → PEM
  private fetchedAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(opts: JwksKeySetOptions) {
    if (!opts.url) throw new Error('JwksKeySet requires a url');
    this.url = opts.url;
    this.ttlMs = opts.ttlMs ?? 5 * 60 * 1000;
    this.minRefetchMs = opts.minRefetchMs ?? 1000;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  /** Resolve a verifying PEM for a kid. Triggers a sync fetch on cold cache or
   *  miss-by-kid; serves stale-then-revalidate on a warm cache past TTL. Never
   *  throws — a refresh failure with no prior cache returns null and the caller
   *  rejects the token; a refresh failure with a stale cache keeps serving the
   *  cache (rotation in flight, momentary outage, etc.). */
  async getKey(kid: string): Promise<string | null> {
    if (!kid) return null;
    const hit = this.keys.get(kid);
    if (hit) {
      // Warm-cache stale-while-revalidate: serve immediately, refresh in bg.
      if (Date.now() - this.fetchedAt > this.ttlMs) {
        void this.refresh().catch(() => { /* keep stale */ });
      }
      return hit;
    }
    // Miss-by-kid (or cold cache): block on a single in-flight refresh. Swallow
    // refresh errors so the lookup gracefully returns null instead of throwing
    // into the caller's verify path (which would surface as a 500, not a 401).
    try { await this.ensureFresh(); } catch { /* keep cache, return null below */ }
    return this.keys.get(kid) ?? null;
  }

  /** Force a refresh. Useful in tests or in an admin "I just rotated, drop the
   *  cache" path. */
  async refresh(): Promise<void> {
    return this.ensureFresh(/* force */ true);
  }

  private async ensureFresh(force = false): Promise<void> {
    if (!force && Date.now() - this.fetchedAt < this.minRefetchMs) return;
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await this.fetchImpl(this.url, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`JWKS fetch ${res.status}`);
        const doc = (await res.json()) as JwksDoc;
        const next = new Map<string, string>();
        for (const jwk of doc.keys ?? []) {
          if (!jwk.kid) continue;
          try {
            // Node accepts `format: 'jwk'` on createPublicKey since 16.x; export
            // to SPKI PEM so the rest of the auth path uses one canonical shape.
            const keyObj = createPublicKey({ key: jwk as any, format: 'jwk' });
            const pem = keyObj.export({ type: 'spki', format: 'pem' }) as string;
            next.set(jwk.kid, pem);
          } catch {
            // Skip a malformed JWK rather than poisoning the entire set.
          }
        }
        if (next.size > 0) {
          this.keys = next;
          this.fetchedAt = Date.now();
        }
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }
}
