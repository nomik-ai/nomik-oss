// SECURITY — inbox-authority VERIFY side (anti-impersonation for the agent inbox wire).
//
// Companion to packages/platform/src/auth-s2s/inboxAuthority.ts (the SIGN side). This module runs
// INSIDE the sandbox (it's bundled into the agent-worker), so it must be dependency-free: the worker
// bundle cannot import @nomik/platform (would pull pg/express). RS256 verification is done with
// Node's built-in `crypto` against the s2s PUBLIC key — the only key the sandbox holds (the private
// key never enters a sandbox). Verify-only here; a sandbox can verify but can never mint.
//
// THE PRIVILEGED CLASS. An inbox envelope ASSERTS AUTHORITY (and therefore needs a valid signature)
// iff ANY of:
//   - `from` starts with `system.`            → admin/board-turn classification + rate-limit reset
//   - `from === operatorPrincipalId`           → wakes a dormant agent + rate-exempt + 'human' class
//   - `wakeAuthorized === true`                → rouses a self-rested agent
//   - `type ∈ {approval_resolved, approval_expired, user_answer}` → privileged typed handling
// A normal peer prose message (a real agent `from`, no wake, no type) asserts NO authority and needs
// NO signature — it is already untrusted and grants nothing.
//
// FAIL-CLOSED TO NO-PRIVILEGE. When an envelope asserts authority but the signature is ABSENT,
// INVALID, EXPIRED, or its bound claims DON'T MATCH the envelope, the worker must NOT act on the
// privileged fields — it strips them (treat as untrusted prose from an untrusted sender). The
// message still delivers; it just grants nothing. A valid, matching signature → full privileged
// handling. This makes a missed producer degrade ONE flow's privilege (catchable in tests), never
// break delivery, and SECURE by default.

import { createPublicKey, createVerify, KeyObject } from 'node:crypto';

/** The bound-claim namespace key — MUST equal `INBOX_AUTHORITY_CLAIM` on the sign side. */
const CLAIM = 'inbox';

/** The s2s issuer/audience the sign side stamps (= SERVICE_ISSUER / SERVICE_AUDIENCE in @nomik/platform).
 *  Pinned literally here (the worker can't import the constants); `inbox-authority-parity-test`
 *  asserts they stay equal to the platform values so a rename can't silently desync. */
const EXPECTED_ISSUER = 'agentworkspace-services';
const EXPECTED_AUDIENCE = 'agentworkspace-services';

/** The minimal envelope shape the authority check reads. Mirrors the privileged subset of
 *  InboxMessage (inboxEnvelope.ts). All optional — a bare prose message sets none. */
export interface AuthorityEnvelope {
  from?: unknown;
  to?: unknown;
  wakeAuthorized?: unknown;
  type?: unknown;
  approvalId?: unknown;
  askId?: unknown;
  authoritySig?: unknown;
}

const PRIVILEGED_TYPES = new Set(['approval_resolved', 'approval_expired', 'user_answer']);

/** THE PRIVILEGED-CLASS PREDICATE (the one shared definition). True iff the envelope asserts
 *  authority — i.e. acting on it would grant a privilege a normal peer message must not. The worker
 *  calls this to decide whether a signature is REQUIRED. `operatorPrincipalId` is the workspace
 *  operator's principal id (OPERATOR_USER_ID in the worker). */
export function assertsInboxAuthority(env: AuthorityEnvelope, operatorPrincipalId: string | undefined): boolean {
  const from = typeof env.from === 'string' ? env.from : '';
  if (from.startsWith('system.')) return true;
  if (operatorPrincipalId && from === operatorPrincipalId) return true;
  if (env.wakeAuthorized === true) return true;
  if (typeof env.type === 'string' && PRIVILEGED_TYPES.has(env.type)) return true;
  return false;
}

// ── RS256 JWT verify (dependency-free) ───────────────────────────────────────

function b64urlToBuffer(s: string): Buffer {
  // base64url → base64 (+ pad) → Buffer. Throws-free; a malformed segment yields a buffer that
  // simply fails signature/JSON verification downstream (→ no privilege).
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function normalizePem(raw: string): string {
  // Mirror the platform PEM loader: env transports may collapse a PEM to a single base64 line.
  if (raw.includes('-----BEGIN')) return raw;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) return decoded;
  } catch {
    // fall through
  }
  return raw;
}

/** Load the s2s public key from the sandbox env (SERVICE_S2S_PUBLIC_KEY, injected by
 *  DockerContainerService). Returns null when unset/unparseable — the worker then fail-closes EVERY
 *  privileged envelope to no-privilege (a misconfigured sandbox can't be tricked into honoring a
 *  forged privilege). Cached: the key is immutable for a sandbox's life. */
let _cachedKey: KeyObject | null | undefined;
function loadPublicKey(): KeyObject | null {
  if (_cachedKey !== undefined) return _cachedKey;
  const raw = process.env.SERVICE_S2S_PUBLIC_KEY;
  if (!raw) { _cachedKey = null; return null; }
  try {
    _cachedKey = createPublicKey(normalizePem(raw));
  } catch {
    _cachedKey = null;
  }
  return _cachedKey;
}

/** Test-only key override (so the parity/forgery tests can verify against a fresh keypair without
 *  the env). Production never calls this. */
export function _setInboxAuthorityPublicKeyForTest(pem: string | null): void {
  _cachedKey = pem === null ? null : (() => { try { return createPublicKey(normalizePem(pem)); } catch { return null; } })();
}

interface DecodedAuthorityToken {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  [CLAIM]?: Record<string, unknown>;
}

/** Verify a compact RS256 JWS string against the s2s public key + issuer/audience/expiry. Returns the
 *  decoded payload on success, null on ANY failure (no key, wrong alg, bad signature, wrong
 *  iss/aud, expired, malformed). Pure-ish (reads the cached key + clock). */
function verifyRs256(token: string): DecodedAuthorityToken | null {
  const key = loadPublicKey();
  if (!key) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string; typ?: string };
  let payload: DecodedAuthorityToken;
  try {
    header = JSON.parse(b64urlToBuffer(headerB64).toString('utf8'));
    payload = JSON.parse(b64urlToBuffer(payloadB64).toString('utf8'));
  } catch {
    return null;
  }
  // Pin the algorithm — reject `alg: none` and any non-RS256 (incl. an attacker downgrading to an
  // HMAC alg that would verify the public key AS a shared secret, the classic JWT confusion attack).
  if (header.alg !== 'RS256') return null;
  const signingInput = `${headerB64}.${payloadB64}`;
  let ok: boolean;
  try {
    ok = createVerify('RSA-SHA256').update(signingInput).verify(key, b64urlToBuffer(sigB64));
  } catch {
    return null;
  }
  if (!ok) return null;
  if (payload.iss !== EXPECTED_ISSUER) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
  if (aud !== EXPECTED_AUDIENCE) return null;
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
  return payload;
}

/** Reconstruct the bound-claim object from the LIVE envelope — MUST match buildInboxAuthorityClaims
 *  on the sign side field-for-field (pinned by inbox-authority-parity-test). The string coercion +
 *  omitted-optional discipline keeps the two reconstructions identical. */
function envelopeClaims(env: AuthorityEnvelope, workspaceId: string): Record<string, string> {
  const claims: Record<string, string> = {
    w: workspaceId,
    f: typeof env.from === 'string' ? env.from : '',
    t: typeof env.to === 'string' ? env.to : '',
    wake: env.wakeAuthorized === true ? '1' : '0',
  };
  if (typeof env.type === 'string') claims.ty = env.type;
  if (typeof env.approvalId === 'string') claims.ap = env.approvalId;
  if (typeof env.askId === 'string') claims.ak = env.askId;
  return claims;
}

/** VERIFY an envelope's `authoritySig` against its OWN privileged fields. True iff the signature is
 *  present, RS256-valid against the s2s public key, unexpired, from the right issuer/audience, AND
 *  every bound claim equals the live envelope's value (so a signature minted for a different
 *  from/approvalId/type/to is rejected — cross-envelope replay closed).
 *
 *  `workspaceId` is the worker's own WORKSPACE_ID (the sandbox is single-workspace); it's bound into
 *  the claims so a signature minted for workspace A can't be replayed in workspace B's sandbox. */
export function verifyInboxAuthority(env: AuthorityEnvelope, workspaceId: string): boolean {
  if (typeof env.authoritySig !== 'string' || !env.authoritySig) return false;
  const payload = verifyRs256(env.authoritySig);
  if (!payload) return false;
  const bound = payload[CLAIM];
  if (!bound || typeof bound !== 'object') return false;
  const expected = envelopeClaims(env, workspaceId);
  // Exact key-set + value match in BOTH directions: the signed claims must equal the envelope's
  // reconstructed claims with no extra keys (an attacker can't bind a superset/subset).
  const boundKeys = Object.keys(bound);
  const expectedKeys = Object.keys(expected);
  if (boundKeys.length !== expectedKeys.length) return false;
  for (const k of expectedKeys) {
    if ((bound as Record<string, unknown>)[k] !== expected[k]) return false;
  }
  return true;
}
