// RFC 7636 PKCE verification for the browser_extension public client (BROWSER-EXTENSION-RELAY §5).
// S256 ONLY — the `plain` method is rejected (a network observer who sees `plain` learns the verifier).
// Pure crypto, no I/O — unit-tested in test/oauth-pkce-test.ts.

import { createHash, timingSafeEqual } from 'crypto';

/** base64url( SHA-256( input ) ) — the S256 challenge transform. */
export function base64UrlSha256(input: string): string {
  return createHash('sha256')
    .update(input)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// code_verifier: 43–128 chars of the unreserved set (RFC 7636 §4.1).
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** Verify a code_verifier against the stored code_challenge. Constant-time compare; S256 required. */
export function verifyPkce(codeVerifier: string, codeChallenge: string, method = 'S256'): boolean {
  if (method !== 'S256') return false;
  if (typeof codeVerifier !== 'string' || !VERIFIER_RE.test(codeVerifier)) return false;
  if (typeof codeChallenge !== 'string' || codeChallenge.length === 0) return false;
  const expected = Buffer.from(base64UrlSha256(codeVerifier));
  const provided = Buffer.from(codeChallenge);
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/** A well-formed S256 challenge is itself a base64url-of-32-bytes string (43 chars, no padding). */
export function isValidChallenge(challenge: string): boolean {
  return typeof challenge === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(challenge);
}
