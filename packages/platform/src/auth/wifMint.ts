// WS-CONNECTORS-LLM Phase 5b — Workload Identity Federation assertion JWT.
//
// Companion to `mintAgentJwt` in mint.ts: signs a short-lived JWT bearing
// workload-identity claims (RFC 7523 jwt-bearer grant — the assertion the
// runtime POSTs to a provider's OAuth token endpoint to exchange for a
// short-lived provider access token).
//
// First caller: Anthropic WIF (Phase 5b). The runtime signs an assertion
// JWT and POSTs to `https://api.anthropic.com/v1/oauth/token` with
// `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<JWT>`;
// Anthropic verifies the signature against Nomik's JWKS (the same JWKS
// accounts-api serves), checks the iss/sub/aud against the customer-
// configured federation rule, returns a 1-hour `sk-ant-oat01-…` token.
//
// Second caller (planned): Vertex WIF — same JWT shape exchanged at Google
// STS for a federated token, then used to impersonate the customer's GCP
// service account. The third caller will be the LEAN-justifying refactor
// point if the shape needs generalisation (today: parameterised on iss/
// sub/aud + a free-form workload claim object).
//
// Reuses `loadActiveSigningKey(db)` from mint.ts — same auth.jwt_keys
// keyring accounts-api uses, so the existing JWKS endpoint serves WIF
// signatures with no additional rotation/distribution work.

import jwt, { type SignOptions } from 'jsonwebtoken';
import { randomUUID } from 'crypto';

export interface MintWifAssertionOptions {
  /** Private PEM from auth.jwt_keys (loadActiveSigningKey returns this). */
  privatePem: string;
  /** Active key id — stamped as the JWT `kid` header so the receiving party
   *  (Anthropic / Google STS) picks the right JWKS entry. */
  kid: string;
  /** `iss` claim. MUST match the federation rule's configured issuer URL.
   *  Typical value: 'https://accounts.nomik.com' (the accounts-api's host),
   *  but the customer can configure any rule on the provider side and pass
   *  the matching value here. */
  issuer: string;
  /** `sub` claim. Identifies the workload — typically `workspace_id`. The
   *  customer's federation rule has a `subject` predicate that matches
   *  against this. */
  subject: string;
  /** `aud` claim. Provider-specific:
   *    Anthropic: 'https://api.anthropic.com/v1/oauth/token'
   *    Google STS: 'https://sts.googleapis.com'
   *  The federation rule on the provider side dictates the expected value. */
  audience: string;
  /** Optional free-form workload-identity claims (e.g., `{ workspace_id,
   *  principal_id }` for finer-grained rule matching on the provider side).
   *  Merged under the top-level `workload` claim. */
  workloadClaims?: Record<string, unknown>;
  /** JWT lifetime. RFC 7523 recommends short — '5m' (300s) is the default,
   *  longer than the typical exchange round-trip and short enough that a
   *  leaked assertion is unusable. */
  expiresIn?: string | number;
}

const DEFAULT_EXPIRES_IN = '5m';

/**
 * Mint a WIF assertion JWT. The signing key MUST be the platform's active
 * key (caller fetches via `loadActiveSigningKey(db)`); the receiving party
 * verifies against the JWKS endpoint that serves the same keyring.
 *
 * The function is pure modulo the JWT library — no DB/network. Callers
 * cache the signer themselves (matches the AgentJwtMinter pattern at the
 * runtime-api side: 5-minute TTL).
 */
export function mintWifAssertion(opts: MintWifAssertionOptions): string {
  const payload: Record<string, unknown> = {
    // jti must be unique per assertion (RFC 7523 §3 — replay defense).
    jti: randomUUID(),
    workload: opts.workloadClaims ?? {},
  };
  const signOpts: SignOptions = {
    algorithm: 'RS256',
    keyid: opts.kid,
    expiresIn: (opts.expiresIn ?? DEFAULT_EXPIRES_IN) as SignOptions['expiresIn'],
    issuer: opts.issuer,
    audience: opts.audience,
    subject: opts.subject,
  };
  return jwt.sign(payload, opts.privatePem, signOpts);
}
