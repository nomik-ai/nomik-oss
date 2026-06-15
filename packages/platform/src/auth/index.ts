// Shared JWT verification + Express auth middleware. RS256-only — accounts-api signs
// with a private key, every other service verifies with the public key. After PR6
// JWKS landed (commits e1c7f2f + this one), verifiers fetch the active+previous public
// keys by `kid` from `/.well-known/jwks.json` via a process-shared `JwksKeySet`; the
// static `JWT_PUBLIC_KEY` env is purely a bootstrap fallback used until the keyset
// hydrates. The per-service revocation divergence (accounts checks DB session
// revocation) is handled by the optional `checkRevoked` hook.

import jwt from 'jsonwebtoken';
import { LRUCache } from 'lru-cache';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { JwtClaims, AuthedRequest } from '../types';
import { ApiResponse } from '../http/ApiResponse';
import { ERROR_CODES, type ErrorCode } from '../http/ErrorCodes';
import { JwksKeySet } from './jwks';
import { isRevoked as denylistIsRevoked } from '../denylist';
import { ACCESS_COOKIE, parseCookie } from './cookies';

const ISSUER = 'agentworkspace-auth';
const AUDIENCE = 'agentworkspace-users';

// In-process LRU for verifyJwt results. RSA-PSS signature verify is ~150-400µs
// per call; workspace-web polls ~10 endpoints across N tabs every 4-20s, so
// every active user generates 50-200 verifies/sec — 15-60ms of accumulated CPU
// per active user otherwise. Keyed by the raw token (immutable string, ~500B);
// cached for min(60s, claims.exp - now_seconds) so a revocation can't be
// bypassed beyond the natural token lifetime. The denylist check (DB / Redis)
// is STILL applied at the middleware layer — this cache only skips the
// crypto, not the revocation gate. Default 10k entries × ~1KB = ~10MB cap.
//
// Tokens that fail verification are NOT cached (negative cache would hold
// forever for forged tokens until LRU pressure evicts them — a small DoS).
const verifyCache = new LRUCache<string, JwtClaims>({
  max: 10_000,
  ttl: 60_000, // upper bound; per-entry ttl is set on .set() below
});

export interface VerifyJwtOptions {
  // PR6 JWKS: prefer a key set when set — fetches the verifying PEM by the
  // token's `kid` header. Rotation flips the issuer's active row in
  // auth.jwt_keys; the next miss-by-kid here triggers a fetch and the new
  // key is live without a restart.
  keySet?: JwksKeySet;
  // Static PEM override — wins over keySet (used in tests + the bootstrap
  // path before JWKS is wired). Falls back to process.env.JWT_PUBLIC_KEY.
  publicKey?: string;
  issuer?: string;
  audience?: string;
  // Verify the SIGNATURE but accept an expired token. ONLY for the agent-token
  // re-mint path (G-SM-11): the signature proves the principal; expiry is the
  // very thing being renewed. Callers MUST pair this with a denylist check so a
  // revoked/terminated token still can't renew. Never use for access control.
  ignoreExpiration?: boolean;
}

// Decode a PEM that may have been base64-wrapped for env transport (Heroku/Vercel-style:
// `-----BEGIN PUBLIC KEY-----` lines collapsed to one base64 line). If the input
// already contains the PEM header, it's passed through as-is; otherwise it's treated as
// base64 of a full PEM.
function normalizePem(raw: string): string {
  if (raw.includes('-----BEGIN')) return raw;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) return decoded;
  } catch {
    // fall through
  }
  return raw;
}

// Module-shared env keyset for callers that don't construct their own (the WS upgrade
// authorizers, ctl-channel re-mint). Same resolution createAuthMiddleware uses (explicit >
// env JWKS_URL > static JWT_PUBLIC_KEY) — without it, bare verifyJwt() silently fell back to
// the static bootstrap key and rejected every token once the accounts signer rotated past it,
// which killed ALL WebSocket upgrades minted after the rotation while HTTP kept working.
let envKeySet: JwksKeySet | null | undefined;
function defaultKeySet(): JwksKeySet | undefined {
  if (envKeySet === undefined) {
    envKeySet = process.env.JWKS_URL ? new JwksKeySet({ url: process.env.JWKS_URL }) : null;
  }
  return envKeySet ?? undefined;
}

// Verify a raw access token; returns claims or null. Never throws. RS256-only.
// Async because the JWKS key set may need a network fetch on miss-by-kid.
export async function verifyJwt(token: string | undefined, opts: VerifyJwtOptions = {}): Promise<JwtClaims | null> {
  if (!token) return null;
  // Cache hit fast path. `ignoreExpiration` is the agent-token re-mint flow
  // (G-SM-11) — it bypasses the cache so a renewing token always gets a fresh
  // signature check + can't pick up a stale-cached "valid" entry from a prior
  // verify. Static `publicKey` (tests/bootstrap) also bypasses to keep test
  // determinism — tests rotate keys and would see stale cache otherwise.
  if (!opts.ignoreExpiration && !opts.publicKey) {
    const cached = verifyCache.get(token);
    if (cached) return cached;
  }
  // Resolution order: explicit `publicKey` (tests/bootstrap) > JWKS by kid >
  // process.env.JWT_PUBLIC_KEY (legacy fallback). NEVER mixes — once a kid
  // resolves via the keyset, that's the only PEM tried.
  let key: string | null = null;
  const keySet = opts.keySet ?? defaultKeySet();
  if (opts.publicKey) {
    key = normalizePem(opts.publicKey);
  } else if (keySet) {
    const header = jwt.decode(token, { complete: true })?.header as { kid?: string } | undefined;
    if (header?.kid) {
      try {
        key = await keySet.getKey(header.kid);
      } catch {
        key = null;
      }
    }
  }
  if (!key && process.env.JWT_PUBLIC_KEY) {
    key = normalizePem(process.env.JWT_PUBLIC_KEY);
  }
  if (!key) return null;
  try {
    const decoded = jwt.verify(token, key, {
      algorithms: ['RS256'],
      issuer: opts.issuer ?? ISSUER,
      audience: opts.audience ?? AUDIENCE,
      ignoreExpiration: opts.ignoreExpiration ?? false
    }) as any;

    if (!decoded || typeof decoded.displayName !== 'string') return null;

    // Revocation identity is mandatory. The denylist (WS11 §2.2) revokes by
    // `sessionId ?? jti`; a token carrying NEITHER would have `isRevoked(undefined)`
    // short-circuit to "not revoked" and could never be logged-out/killed. Both
    // legitimate token shapes always carry one — human tokens stamp `jwtid` (=
    // session id, JwtTokenService), agent tokens stamp `sessionId` (mint.ts) — so
    // rejecting the no-id case closes a revocation-bypass-by-omission without
    // affecting any real caller.
    if (typeof decoded.sessionId !== 'string' && typeof decoded.jti !== 'string') return null;

    // WS6 Phase 2 — agent token discriminator. principalType='agent' must
    // carry principalId + workspaceId; humans (default) must carry userId+email.
    const isAgent = decoded.principalType === 'agent';
    if (isAgent) {
      if (typeof decoded.principalId !== 'string' || typeof decoded.workspaceId !== 'string') return null;
    } else {
      if (typeof decoded.userId !== 'string' || typeof decoded.email !== 'string') return null;
    }

    // Phase D — agent capability set carried in JWT (subset of PRIMITIVES ids).
    // Defensive: accept only string-array shape; anything else → omit (safe
    // default = no positive capability checks pass for this agent).
    const rawCaps = decoded.capabilities;
    const capabilities = Array.isArray(rawCaps) && rawCaps.every((s) => typeof s === 'string')
      ? (rawCaps as string[])
      : undefined;

    // TOOL-ECONOMICS — accept the new `agentId` claim when present (defensive: only
    // surface when it's a string). Legacy tokens without this claim still verify; the
    // field is just undefined downstream.
    const rawAgentId = decoded.agentId;
    const agentId = typeof rawAgentId === 'string' ? rawAgentId : undefined;

    const claims: JwtClaims = {
      userId: decoded.userId,
      email: decoded.email,
      displayName: decoded.displayName,
      isEmailVerified: decoded.isEmailVerified ?? false,
      isActive: decoded.isActive ?? true,
      sessionId: decoded.sessionId ?? decoded.jti,
      principalType: isAgent ? 'agent' : 'human',
      principalId: decoded.principalId,
      workspaceId: decoded.workspaceId,
      capabilities,
      agentId,
      iss: decoded.iss,
      aud: decoded.aud,
      exp: decoded.exp
    };
    // Cache positive verifies — never the ignoreExpiration/publicKey paths (see
    // fast-path comment above). Per-entry TTL = min(60s, remaining lifetime in
    // ms) so a token can't be cached beyond its own expiry.
    if (!opts.ignoreExpiration && !opts.publicKey) {
      const remainingMs = decoded.exp ? decoded.exp * 1000 - Date.now() : 0;
      const ttl = Math.max(0, Math.min(60_000, remainingMs));
      if (ttl > 0) verifyCache.set(token, claims, { ttl });
    }
    return claims;
  } catch {
    return null;
  }
}

export interface AuthMiddlewareOptions {
  // When false, populate `req.user` if a valid token is present, but don't 401 when it's
  // missing/invalid. Default true — every guarded route requires authentication.
  required?: boolean;
  // Reject tokens whose claims say the user is inactive (accounts/workspace).
  requireActive?: boolean;
  // accounts-api injects its session is_revoked check here (DB-backed); others omit
  // it. STACKS on top of the platform denylist — both checks must pass.
  // Returns true when the token should be treated as revoked/invalid.
  checkRevoked?: (claims: JwtClaims, token: string) => Promise<boolean>;
  // PR6 JWKS: shared JWKS key set. The middleware-creator's responsibility is
  // to construct one (typically at service-boot) and pass it here so every
  // request reuses the same cache. When omitted, the env `JWKS_URL` is read
  // and a key set built lazily on first use; if JWKS_URL is also unset, the
  // legacy static `JWT_PUBLIC_KEY` env is the only verifier.
  keySet?: JwksKeySet;
  // WS11 §2.2 cross-service revocation denylist. Default ON — every service
  // checks the shared Redis denylist on every verified token; logout writes
  // the jti so subsequent requests are rejected for the token's full remaining
  // life (denylist TTL floored at the 30m access TTL — see denylist/index.ts).
  // Set false ONLY in tests that don't need Redis (the denylist module also
  // supports REDIS_DENYLIST_DISABLED=true env for the same effect).
  denylist?: boolean;
}

// Token source resolution (BFF topology B2): the `Authorization: Bearer` header
// wins (agent + s2s tokens, plus any non-browser caller), else the browser's
// httpOnly `aw_at` session cookie. Humans no longer send a bearer header — the
// cookie is auto-attached by the browser to every same-site request (and the WS
// upgrade). See docs/specs/SESSION-MANAGEMENT.md §6.0.
function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  if (h && h.startsWith('Bearer ')) return h.slice(7);
  return parseCookie(req.headers.cookie, ACCESS_COOKIE);
}

function reject(res: Response, instance: string, code: ErrorCode = ERROR_CODES.AUTH_REQUIRED): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(401).json(ApiResponse.authenticationProblem(instance, undefined, code));
}

// Build the Express auth middleware. Sets (req as AuthedRequest).user and .tokenData.
export function createAuthMiddleware(opts: AuthMiddlewareOptions = {}): RequestHandler {
  const required = opts.required ?? true;
  const requireActive = opts.requireActive ?? false;
  const denylistEnabled = opts.denylist ?? true; // WS11 §2.2 — default ON for every service
  // Resolve the JWKS key set once at middleware construction. Explicit > env
  // > undefined (which falls back to the static `JWT_PUBLIC_KEY` legacy path).
  const keySet = opts.keySet ?? (process.env.JWKS_URL ? new JwksKeySet({ url: process.env.JWKS_URL }) : undefined);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = bearer(req);
    let claims = await verifyJwt(token, { keySet });
    // Tracks WHY claims became null after a successful verify — distinguishes
    // token_revoked (denylist hit OR per-service revocation) from a generic
    // auth_required (no token / bad signature / inactive user). Engines like
    // Nomik read this code to know whether to retry-with-new-token vs surface
    // "operator must re-login" verbatim.
    let rejectionCode: ErrorCode = ERROR_CODES.AUTH_REQUIRED;

    if (claims && requireActive && !claims.isActive) {
      claims = null;
    }

    // WS11 §2.2 — cross-service denylist check. Runs BEFORE the per-service
    // checkRevoked so every verifier (not just accounts-api) honors logout
    // within one access-TTL window. Fail-CLOSED on Redis outage (the denylist
    // module returns true on any read error).
    if (claims && denylistEnabled) {
      if (await denylistIsRevoked(claims.sessionId)) {
        claims = null;
        rejectionCode = ERROR_CODES.TOKEN_REVOKED;
      }
    }

    if (claims && opts.checkRevoked) {
      try {
        if (await opts.checkRevoked(claims, token as string)) {
          claims = null;
          rejectionCode = ERROR_CODES.TOKEN_REVOKED;
        }
      } catch {
        claims = null;
        rejectionCode = ERROR_CODES.TOKEN_REVOKED;
      }
    }

    if (claims) {
      const authed = req as AuthedRequest;
      // Auth-layer internal: populate req.agent OR req.user from the verified
      // claims. Controllers do NOT read these directly — they read req.principal
      // (set by requireRole, which converges both token types onto one shape).
      // See docs/specs/IDENTITY-UNIFICATION.md §1.1.
      if (claims.principalType === 'agent') {
        authed.agent = {
          principalId: claims.principalId!,
          displayName: claims.displayName,
          workspaceId: claims.workspaceId!,
          sessionId: claims.sessionId,
          capabilities: claims.capabilities,
          // TOOL-ECONOMICS — surface the dedicated agentId claim when present.
          // Legacy tokens leave it undefined; consumers (e.g. analyticsIngestGuards
          // assertSelf) fall back to displayName.
          ...(claims.agentId ? { agentId: claims.agentId } : {}),
        };
      } else {
        authed.user = { id: claims.userId!, email: claims.email!, displayName: claims.displayName, sessionId: claims.sessionId };
        authed.tokenData = {
          userId: claims.userId!,
          email: claims.email!,
          displayName: claims.displayName,
          isEmailVerified: claims.isEmailVerified ?? false,
          isActive: claims.isActive,
          sessionId: claims.sessionId
        };
      }
      next();
      return;
    }

    if (required) {
      // F-LOW-3 — RFC 7807 §3.1.5 expects the resource URI for `instance`,
      // not the sub-router-relative path. req.path inside a router mounted
      // via app.use('/v1/foo', router) strips the mount, so a 401 from a
      // GET /v1/auth/me would emit `instance: /me`. originalUrl preserves
      // the full URI the caller actually requested.
      reject(res, req.originalUrl, rejectionCode);
      return;
    }

    next();
  };
}
