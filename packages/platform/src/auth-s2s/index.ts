// WS11 §2.3 — scoped service-to-service JWT.
//
// User JWTs (RS256, aud=agentworkspace-users) authenticate humans against the
// control plane. A SEPARATE token class authenticates one service calling
// another: aud=agentworkspace-services, sub=<callerService>. Forwarding a
// user JWT across services (the previous approach in RuntimeApiClient and
// Ws3CapClient) conflated two concerns — the human's identity and the
// caller's identity — and gave any service that received the token the
// ability to act AS that human. Service tokens decouple them: a service
// announces itself with its own principal, the receiver verifies the audience
// + caller pair, and the human-identity story stays on the user-JWT path.
//
// Trust model (v1):
//   - Single shared RSA keypair (`SERVICE_S2S_PRIVATE_KEY` /
//     `SERVICE_S2S_PUBLIC_KEY`) used by every service. The asymmetry vs
//     HS256 shows up in production posture: the private key only ships to
//     services that need to MINT (every backend, for now); the public key
//     is the verification anchor every receiver requires. Per-service
//     keypairs + rotation via the existing auth.jwt_keys table (PR6) is a
//     follow-up — env-loaded keys keep this PR small.
//   - Receivers ALWAYS pin `expectedCaller` (sub). A leaked private key
//     lets an attacker mint any sub; the per-route caller pin is what
//     bounds the blast radius (runtime-api session-create only accepts
//     `sub=agents-api`, never any other service).
//
// Why this module sits next to `auth/` rather than inside it:
//   - Different audience, different claim shape, different verification
//     defaults (no JWKS, no denylist, no session DB). Bundling them would
//     muddy the user-auth contract that every service relies on.
//   - The user-auth surface is locked (WS-ISO + WS11 §2.2 shipped). The
//     s2s module is the additive WS11 §2.3 surface.

import jwt, { SignOptions } from 'jsonwebtoken';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ApiResponse } from '../http/ApiResponse';

// Re-export the outbound fetch helper (P1.6) so consumers get the whole s2s
// surface — mint + verify + middleware + outbound — from one barrel.
export { createS2sFetch } from './fetch';
export type { S2sFetch, S2sFetchFactoryOptions, S2sCallOptions } from './fetch';

// The service audience — distinct from `agentworkspace-users` so a user JWT
// presented to a service-only endpoint fails audience verification and a
// service JWT presented to a user-only endpoint likewise fails. The two
// classes never cross-validate.
export const SERVICE_AUDIENCE = 'agentworkspace-services';
export const SERVICE_ISSUER = 'agentworkspace-services';

// Default TTL kept short — a service token's typical lifetime is ONE call.
// 5m absorbs clock skew + retries without expanding the leaked-token window
// beyond the user-JWT denylist (15m). The denylist is NOT consulted for
// service tokens (they're per-call), so TTL is the only bound.
export const DEFAULT_SERVICE_TOKEN_TTL = '5m';

export interface MintServiceTokenOptions {
  /** Override audience for callers that need to talk to a non-default surface. */
  audience?: string;
  /** Time-to-live (jsonwebtoken `expiresIn` string). Defaults to 5m. */
  ttl?: string;
  /** Override the signing key (tests). Defaults to `SERVICE_S2S_PRIVATE_KEY`. */
  privateKey?: string;
  /** Extra non-standard payload claims to BIND into the token (WS5 voice per-job
   *  token: `{workspaceId, channelId, agentId}`). The receiver reads these from
   *  `req.servicePrincipal.claims` and authorizes off them instead of trusting the
   *  request body — so a caller can only act for the (workspace, channel, agent)
   *  the trusted minter scoped the token to. Keys colliding with reserved JWT
   *  claims (sub/aud/iss/iat/exp/nbf/jti) are ignored on verify. */
  claims?: Record<string, string | number | boolean>;
}

export interface VerifiedServicePrincipal {
  /** The calling service's name (JWT `sub`). */
  caller: string;
  /** The audience the token was minted for (JWT `aud`). */
  audience: string;
  /** Issued-at timestamp (seconds since epoch). */
  iat: number;
  /** Expiry timestamp (seconds since epoch). */
  exp: number;
  /** Non-standard bound claims carried in the token (reserved JWT claims stripped).
   *  Empty object when the token carried none. See `MintServiceTokenOptions.claims`. */
  claims: Record<string, unknown>;
}

export interface VerifyServiceTokenOptions {
  /** Pin the expected caller(s). Receivers should ALWAYS set this so a leaked
   *  key can't mint cross-service tokens (e.g. `sub=attacker`) that the
   *  audience filter would otherwise accept. An array pins a small named set
   *  (e.g. a GDPR-erase route accepting accounts-api AND backoffice-api). */
  expectedCaller?: string | string[];
  /** Override the expected audience. Defaults to `agentworkspace-services`. */
  audience?: string;
  /** Override the verification key (tests). Defaults to `SERVICE_S2S_PUBLIC_KEY`. */
  publicKey?: string;
}

// ── PEM helpers ──────────────────────────────────────────────────────────────
// Mirrors the helper in `auth/index.ts`: env transports may collapse a PEM to
// a single base64 line (Heroku/Vercel-style); accept both shapes transparently.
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

function loadPrivateKey(): string {
  const raw = process.env.SERVICE_S2S_PRIVATE_KEY;
  if (!raw) {
    throw new Error(
      'SERVICE_S2S_PRIVATE_KEY is not set — every service that mints s2s tokens (agents-api, workspaces-api, …) requires the shared RS256 signing key in its environment',
    );
  }
  return normalizePem(raw);
}

function loadPublicKey(): string | null {
  const raw = process.env.SERVICE_S2S_PUBLIC_KEY;
  if (!raw) return null;
  return normalizePem(raw);
}

// ── Mint ─────────────────────────────────────────────────────────────────────

/** Mint a service-to-service access token.
 *
 *  - `callerService` becomes the `sub` claim. The receiver pins this to a
 *    specific peer (e.g. runtime-api accepts only `sub=agents-api` on its
 *    internal session-create route). PINNED at the receiver — the mint side
 *    will happily sign any sub.
 *  - `audience` defaults to `agentworkspace-services`; pass a custom value
 *    only when a receiver advertises a more specific audience.
 *  - TTL defaults to 5m. Don't extend it casually; each extension widens the
 *    leaked-token window.
 *
 *  Throws synchronously when the private key is missing — this is a boot
 *  misconfiguration, not a runtime error, and should crash loudly.
 */
export function mintServiceToken(
  callerService: string,
  audience: string = SERVICE_AUDIENCE,
  opts: MintServiceTokenOptions = {},
): string {
  if (!callerService || typeof callerService !== 'string') {
    throw new Error('mintServiceToken requires a non-empty callerService string');
  }
  const privateKey = opts.privateKey ?? loadPrivateKey();
  // `expiresIn` is typed as a literal-union by jsonwebtoken's @types; the
  // runtime accepts any '<n><unit>' string so we widen with `as SignOptions`
  // (the same pattern JwtTokenService uses).
  const signOptions = {
    algorithm: 'RS256',
    issuer: SERVICE_ISSUER,
    audience: opts.audience ?? audience,
    subject: callerService,
    expiresIn: opts.ttl ?? DEFAULT_SERVICE_TOKEN_TTL,
  } as SignOptions;
  return jwt.sign(opts.claims ?? {}, privateKey, signOptions);
}

// Reserved JWT claim names — stripped from the bound-claims surface so a token's
// transport metadata (sub/aud/iss/iat/exp/nbf/jti) can never masquerade as an
// application claim the receiver authorizes off.
const RESERVED_JWT_CLAIMS = new Set(['sub', 'aud', 'iss', 'iat', 'exp', 'nbf', 'jti']);

// ── Verify ───────────────────────────────────────────────────────────────────

/** Verify a service-to-service token. Returns the verified principal on
 *  success, `null` on any failure (bad signature, wrong audience, wrong
 *  issuer, sub mismatch when `expectedCaller` is set, expired, etc.).
 *
 *  Returns `null` (not throws) so the middleware path stays exception-free —
 *  a 401 response is the caller's concern, this is a pure verifier. */
export async function verifyServiceToken(
  token: string | undefined,
  opts: VerifyServiceTokenOptions = {},
): Promise<VerifiedServicePrincipal | null> {
  if (!token) return null;
  const publicKey = opts.publicKey ?? loadPublicKey();
  if (!publicKey) return null;
  try {
    const decoded = jwt.verify(token, publicKey, {
      algorithms: ['RS256'],
      issuer: SERVICE_ISSUER,
      audience: opts.audience ?? SERVICE_AUDIENCE,
    }) as Record<string, unknown> & { sub?: string; aud?: string | string[]; iat?: number; exp?: number };

    if (typeof decoded.sub !== 'string' || !decoded.sub) return null;
    if (opts.expectedCaller) {
      const allowed = Array.isArray(opts.expectedCaller) ? opts.expectedCaller : [opts.expectedCaller];
      if (!allowed.includes(decoded.sub)) return null;
    }
    if (typeof decoded.exp !== 'number' || typeof decoded.iat !== 'number') return null;

    const audClaim = Array.isArray(decoded.aud) ? decoded.aud[0] : decoded.aud;
    if (typeof audClaim !== 'string') return null;

    const claims: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(decoded)) {
      if (!RESERVED_JWT_CLAIMS.has(k)) claims[k] = v;
    }

    return {
      caller: decoded.sub,
      audience: audClaim,
      iat: decoded.iat,
      exp: decoded.exp,
      claims,
    };
  } catch {
    return null;
  }
}

// ── Middleware ───────────────────────────────────────────────────────────────

export interface ServicePrincipal {
  caller: string;
  audience: string;
  /** Non-standard bound claims carried in the token (empty object when none).
   *  Authorize off these, NOT off the request body. See `MintServiceTokenOptions.claims`. */
  claims: Record<string, unknown>;
}

export interface ServiceAuthedRequest extends Request {
  servicePrincipal?: ServicePrincipal;
}

function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  return h && h.startsWith('Bearer ') ? h.slice(7) : undefined;
}

function rejectUnauthenticated(res: Response, instance: string): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(401).json(ApiResponse.authenticationProblem(instance));
}

/** Express middleware that requires a valid service token from a SPECIFIC
 *  caller. Use on internal-only routes that one named peer service is allowed
 *  to call (e.g. `runtime-api` mounts `requireServiceAuth('agents-api')` on
 *  `/api/sandbox/_s2s/sessions`). On success, `req.servicePrincipal` is
 *  populated; on failure, 401 with an RFC 9457 problem document. */
export function requireServiceAuth(expectedCaller: string | string[]): RequestHandler {
  if (!expectedCaller || (Array.isArray(expectedCaller) && expectedCaller.length === 0)) {
    throw new Error('requireServiceAuth requires an expectedCaller (the pinned peer)');
  }
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = bearer(req);
    const verified = await verifyServiceToken(token, { expectedCaller });
    if (!verified) {
      rejectUnauthenticated(res, req.path);
      return;
    }
    (req as ServiceAuthedRequest).servicePrincipal = {
      caller: verified.caller,
      audience: verified.audience,
      claims: verified.claims,
    };
    next();
  };
}

export interface DualAuthOptions {
  /** The set of service callers whose tokens are accepted on this route, in
   *  addition to user tokens. Empty list = effectively user-only. */
  acceptServiceCallers: string[];
}

/** Compose a middleware that accepts EITHER a service token (from one of the
 *  whitelisted callers) OR a user token (verified by the wrapped user middleware).
 *  Service-authed requests bypass the user-auth path entirely and surface as
 *  `req.servicePrincipal` — they do NOT populate `req.user`. Downstream
 *  middleware that depends on `req.user` (workspace-RBAC, quota, kill-switch)
 *  remains user-only for now; routes that want service-token access should
 *  carry their own service-aware downstream chain or live under a dedicated
 *  internal mount. */
export function createUserOrServiceAuthMiddleware(
  userMiddleware: RequestHandler,
  opts: DualAuthOptions,
): RequestHandler {
  const allowed = opts.acceptServiceCallers ?? [];
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = bearer(req);
    if (token && allowed.length > 0) {
      // Try each whitelisted caller. Loop is cheap (1–2 entries in practice)
      // and lets a single route accept tokens from multiple peers.
      for (const caller of allowed) {
        const verified = await verifyServiceToken(token, { expectedCaller: caller });
        if (verified) {
          (req as ServiceAuthedRequest).servicePrincipal = {
            caller: verified.caller,
            audience: verified.audience,
            claims: verified.claims,
          };
          next();
          return;
        }
      }
    }
    // Not a valid service token (or no Authorization header) — fall through
    // to the user-auth path. That path handles the 401 if the user token is
    // also missing/invalid.
    userMiddleware(req, res, next);
  };
}
