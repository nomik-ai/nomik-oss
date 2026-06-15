// Unit test for the browser_extension PKCE security core (BROWSER-EXTENSION-RELAY §5).
// Pure crypto — no Postgres/Redis — so it runs anywhere: PKCE S256 correctness, the client/redirect
// allow-list, and the signed authorization-code envelope (roundtrip + tamper rejection + PKCE binding).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mintState, verifyState, loadOAuthSecret } from '@nomik/platform';
import { verifyPkce, base64UrlSha256, isValidChallenge } from '../src/infrastructure/oauth/pkce';
import { getOAuthClient, isAllowedRedirect, scopesAllowed } from '../src/infrastructure/oauth/oauthClients';

function challenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'.padEnd(64, 'x'); // 64 chars, unreserved set
const EXT_ID = 'a'.repeat(32);

test('verifyPkce accepts a correct S256 verifier/challenge pair', () => {
  assert.equal(verifyPkce(VERIFIER, challenge(VERIFIER)), true);
});
test('verifyPkce rejects a wrong verifier', () => {
  assert.equal(verifyPkce('y'.repeat(64), challenge(VERIFIER)), false);
});
test('verifyPkce rejects the plain method (S256 required)', () => {
  assert.equal(verifyPkce(VERIFIER, VERIFIER, 'plain'), false);
});
test('verifyPkce rejects a too-short verifier', () => {
  assert.equal(verifyPkce('abc', challenge('abc')), false);
});
test('base64UrlSha256 matches an independent oracle', () => {
  assert.equal(base64UrlSha256(VERIFIER), challenge(VERIFIER));
});
test('isValidChallenge accepts a 43-char base64url challenge only', () => {
  assert.equal(isValidChallenge(challenge(VERIFIER)), true);
  assert.equal(isValidChallenge('short'), false);
});

test('client registry: browser_extension exists with a redirect allow-list', () => {
  const c = getOAuthClient('browser_extension');
  assert.ok(c);
  assert.equal(isAllowedRedirect(c!, `https://${EXT_ID}.chromiumapp.org/`), true);
  assert.equal(isAllowedRedirect(c!, `chrome-extension://${EXT_ID}/callback.html`), true);
  assert.equal(isAllowedRedirect(c!, 'https://evil.com/'), false);
  assert.equal(scopesAllowed(c!, ['workspace.browse']), true);
  assert.equal(scopesAllowed(c!, ['admin']), false);
  assert.equal(getOAuthClient('unknown'), null);
});

test('signed auth-code envelope: roundtrip + PKCE binding + tamper rejection', () => {
  const secret = loadOAuthSecret('EXTENSION_OAUTH_STATE_SECRET'); // dev fallback (not production)
  const ch = challenge(VERIFIER);
  const sealed = mintState(
    { userId: 'u1', clientId: 'browser_extension', redirectUri: `https://${EXT_ID}.chromiumapp.org/`, codeChallenge: ch, scope: 'workspace.browse' },
    { secret, ttlMs: 60_000 },
  );
  const decoded = verifyState<{ userId: string; codeChallenge: string }>(sealed.token, { secret });
  assert.ok(decoded);
  assert.equal(decoded!.userId, 'u1');
  assert.equal(verifyPkce(VERIFIER, decoded!.codeChallenge), true); // the code carries the challenge intact
  // Flip a payload byte → HMAC fails → verifyState returns null (no forged codes).
  assert.equal(verifyState('x' + sealed.token.slice(1), { secret }), null);
});
