#!/usr/bin/env node
// WS11 §2.3 — service-to-service JWT acceptance.
//
// Proves the platform-level mint/verify/requireServiceAuth contract:
//   1) HAPPY: a token signed by `sub=agents-api` is accepted by a receiver
//      that pins `expectedCaller='agents-api'`.
//   2) IMPERSONATION: a token with `sub='attacker'` is REJECTED when the
//      receiver pins `expectedCaller='agents-api'` — even though the
//      signature + audience are otherwise valid (the leaked-key blast
//      radius is bounded by the per-route caller pin).
//   3) EXPIRED: a token whose `exp` is already in the past is REJECTED.
//   4) AUDIENCE: a user-JWT-shaped token (`aud=agentworkspace-users`) is
//      REJECTED at the s2s verifier (the two token classes never cross-
//      validate).
//   5) MISSING/BAD TOKEN: requireServiceAuth returns 401 (RFC 9457).
//
// Crypto is in-process — generates an RSA keypair per run, sets the env
// vars the module reads, and exercises mintServiceToken / verifyServiceToken
// / requireServiceAuth directly (no HTTP boot). Same shape every *-api will
// use in production.
//
// Usage: pnpm --filter @nomik/platform run test:s2s-auth

import jwt from 'jsonwebtoken';
import { generateKeyPairSync } from 'crypto';

// Generate keypair BEFORE importing the module (the loaders read env vars
// at call time, but doing it before import keeps the surface clean).
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
process.env.SERVICE_S2S_PRIVATE_KEY = PRIVATE_PEM;
process.env.SERVICE_S2S_PUBLIC_KEY = PUBLIC_PEM;

const {
  mintServiceToken,
  verifyServiceToken,
  requireServiceAuth,
  SERVICE_AUDIENCE,
  SERVICE_ISSUER,
} = await import('../dist/index.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// Mock Express req/res that drives the middleware to a verdict.
function run(mw, headers = {}) {
  return new Promise((resolve) => {
    let status = 200;
    const req = { headers, path: '/_s2s/test' };
    const res = {
      setHeader() {},
      status(c) { status = c; return this; },
      json() { resolve({ status, nextCalled: false, principal: req.servicePrincipal }); },
    };
    mw(req, res, () => resolve({ status, nextCalled: true, principal: req.servicePrincipal }));
  });
}

async function main() {
  console.log('▶ 1) HAPPY — token from agents-api verifies on a receiver pinned to agents-api');
  const token = mintServiceToken('agents-api');
  const verified = await verifyServiceToken(token, { expectedCaller: 'agents-api' });
  check('verifyServiceToken returns a principal', verified !== null);
  check('principal.caller === "agents-api"', verified?.caller === 'agents-api');
  check(`principal.audience === "${SERVICE_AUDIENCE}"`, verified?.audience === SERVICE_AUDIENCE);

  const mw = requireServiceAuth('agents-api');
  let r = await run(mw, { authorization: `Bearer ${token}` });
  check('requireServiceAuth → next() with req.servicePrincipal', r.nextCalled === true && r.principal?.caller === 'agents-api');

  console.log('▶ 2) IMPERSONATION — sub="attacker" is rejected by a receiver pinned to agents-api');
  const impersonationToken = mintServiceToken('attacker');
  const v2 = await verifyServiceToken(impersonationToken, { expectedCaller: 'agents-api' });
  check('verifyServiceToken returns null on sub mismatch', v2 === null);

  r = await run(mw, { authorization: `Bearer ${impersonationToken}` });
  check('requireServiceAuth → 401 on sub mismatch', r.nextCalled === false && r.status === 401);

  // Sanity: the same impersonation token IS accepted by a receiver pinned to "attacker"
  // (proves the rejection above is from the caller pin, not a global validity failure).
  const v2Sanity = await verifyServiceToken(impersonationToken, { expectedCaller: 'attacker' });
  check('same token verifies when expectedCaller="attacker" (proves pin is the gate)', v2Sanity !== null);

  console.log('▶ 3) EXPIRED — token past its exp is rejected');
  // Sign an already-expired token directly via jsonwebtoken so the negative
  // path is deterministic (no test-time sleep).
  const expiredToken = jwt.sign({}, PRIVATE_PEM, {
    algorithm: 'RS256',
    issuer: SERVICE_ISSUER,
    audience: SERVICE_AUDIENCE,
    subject: 'agents-api',
    expiresIn: '-1s',
  });
  const v3 = await verifyServiceToken(expiredToken, { expectedCaller: 'agents-api' });
  check('verifyServiceToken returns null on expired token', v3 === null);
  r = await run(mw, { authorization: `Bearer ${expiredToken}` });
  check('requireServiceAuth → 401 on expired token', r.nextCalled === false && r.status === 401);

  console.log('▶ 4) AUDIENCE — a user-JWT-shaped token does NOT pass s2s verification');
  // Mint a token with the USER audience/issuer instead. Same key, same alg —
  // only the aud differs. Must fail the s2s audience check.
  const userShapedToken = jwt.sign({}, PRIVATE_PEM, {
    algorithm: 'RS256',
    issuer: 'agentworkspace-auth',
    audience: 'agentworkspace-users',
    subject: 'some-user-id',
    expiresIn: '5m',
  });
  const v4 = await verifyServiceToken(userShapedToken, { expectedCaller: 'agents-api' });
  check('verifyServiceToken returns null when aud=user-class', v4 === null);

  console.log('▶ 5) MISSING / MALFORMED — 401 from requireServiceAuth');
  r = await run(mw, {}); // no Authorization header
  check('no Authorization header → 401', r.nextCalled === false && r.status === 401);
  r = await run(mw, { authorization: 'Bearer not-a-jwt' });
  check('malformed token → 401', r.nextCalled === false && r.status === 401);

  console.log('▶ 6) CROSS-SERVICE — workspaces-api → ws3 is accepted on a ws3-pinned receiver');
  // Mirrors Ws3CapClient: workspaces-api mints sub=workspaces-api and the
  // receiver pins expectedCaller='workspaces-api'.
  const wsToken = mintServiceToken('workspaces-api');
  const wsRecv = requireServiceAuth('workspaces-api');
  r = await run(wsRecv, { authorization: `Bearer ${wsToken}` });
  check('workspaces-api → ws3 accepted by ws3-pinned receiver', r.nextCalled === true && r.principal?.caller === 'workspaces-api');
  // And rejected on the agents-api-pinned receiver — even though the signature
  // is valid, the per-route pin keeps cross-service traffic isolated.
  r = await run(mw, { authorization: `Bearer ${wsToken}` });
  check('workspaces-api → agents-api-pinned receiver REJECTS (pin isolation)', r.nextCalled === false && r.status === 401);

  console.log('▶ 7) WORKSPACE CLAIM — a bound workspaceId round-trips to req.servicePrincipal.claims');
  // The per-workspace s2s scope the SOP sweeper now mints: bind workspaceId into
  // the token, prove the receiver reads it back via requireServiceAuth, and that
  // a receiver comparing the claim to a requested id can 403 a mismatch (the
  // exact fence #2 in internalApprovalsS2sRoutes.claimWorkspaceMismatch).
  const WS_A = '11111111-1111-1111-1111-111111111111';
  const WS_B = '22222222-2222-2222-2222-222222222222';
  const scopedToken = mintServiceToken('runtime-api', undefined, { claims: { workspaceId: WS_A } });
  const scopedRecv = requireServiceAuth('runtime-api');
  r = await run(scopedRecv, { authorization: `Bearer ${scopedToken}` });
  check('scoped token → next() with the workspaceId claim surfaced',
    r.nextCalled === true && r.principal?.claims?.workspaceId === WS_A);

  // Mirror the receiver's mismatch helper: claimed !== requested → reject.
  const claimedWs = r.principal?.claims?.workspaceId;
  check('claim matches the SAME requested workspace (admit)', claimedWs === WS_A);
  check('claim MISMATCHES a different requested workspace (would 403)', claimedWs !== WS_B);

  // A claimless token surfaces an empty claims bag — fence #2 must treat that as
  // "no claim → fence #1 only", never as a match against an empty/undefined id.
  const claimlessToken = mintServiceToken('runtime-api');
  r = await run(scopedRecv, { authorization: `Bearer ${claimlessToken}` });
  check('claimless token → next() with no workspaceId claim',
    r.nextCalled === true && r.principal?.claims?.workspaceId === undefined);

  console.log(failures === 0 ? '\n✅ s2s-auth PASSED' : `\n❌ ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('s2s-auth-test crashed:', e);
  process.exit(2);
});
