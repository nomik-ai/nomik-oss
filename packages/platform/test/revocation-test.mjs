#!/usr/bin/env node
// WS11 §2.2 — per-token revocation denylist acceptance.
// Proves the platform-level denylist is consulted by createAuthMiddleware
// (so EVERY service rejects a logged-out token, not just accounts-api), and
// that the fail-CLOSED policy holds when Redis is unreachable.
//
// No HTTP boot; exercises the middleware directly with a mock req/res — the
// same surface every *-api uses. Fast.
//
// Usage: pnpm --filter @nomik/platform run test:revocation
// Env:   REDIS_URL or REDIS_HOST/REDIS_PORT (defaults to localhost:6379).
//        Test bumps REDIS_DB to 15 so it never collides with dev data.

import jwt from 'jsonwebtoken';
import { generateKeyPairSync } from 'crypto';
import { createAuthMiddleware, revokeToken, isRevoked, closeDenylist } from '../dist/index.js';

// Isolate from any dev Redis state: use DB 15 (Redis ships with 16 dbs 0-15).
process.env.REDIS_DB = process.env.REDIS_DB || '15';

const ISSUER = 'agentworkspace-auth';
const AUDIENCE = 'agentworkspace-users';
const JTI = `test-jti-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// Mint a real RS256 token (same shape accounts-api signs) so we exercise the
// real verifyJwt code path, not a mock.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
process.env.JWT_PUBLIC_KEY = PUBLIC_PEM; // verifyJwt fallback path

function mintToken(jti, ttlSeconds = 60) {
  return jwt.sign(
    { userId: 'test-user', email: 'test@local', displayName: 'Test', isEmailVerified: true, isActive: true, sessionId: jti },
    PRIVATE_PEM,
    { algorithm: 'RS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: ttlSeconds, jwtid: jti }
  );
}

// Drive the middleware to a verdict: resolves { status, nextCalled }.
function run(mw, token) {
  return new Promise((resolve) => {
    let status = 200;
    const req = { headers: { authorization: `Bearer ${token}` }, path: '/test' };
    const res = {
      setHeader() {},
      status(c) { status = c; return this; },
      json() { resolve({ status, nextCalled: false }); }
    };
    mw(req, res, () => resolve({ status, nextCalled: true }));
  });
}

async function main() {
  console.log('▶ 1) Happy path — fresh token verifies through middleware');
  const mw = createAuthMiddleware({}); // default denylist:true
  const token = mintToken(JTI);
  let r = await run(mw, token);
  check('fresh token → next() called (200)', r.nextCalled === true && r.status === 200);

  console.log('▶ 2) Revoke via denylist → SAME token now rejected');
  await revokeToken(JTI, 60);
  r = await run(mw, token);
  check('after revokeToken → 401', r.nextCalled === false && r.status === 401);

  console.log('▶ 3) isRevoked() returns true for the revoked jti, false for a fresh one');
  check('isRevoked(JTI) === true', (await isRevoked(JTI)) === true);
  const freshJti = `${JTI}-other`;
  check(`isRevoked(${freshJti}) === false`, (await isRevoked(freshJti)) === false);

  console.log('▶ 4) Different jti, fresh token → still passes');
  const tokenB = mintToken(freshJti);
  r = await run(mw, tokenB);
  check('unrelated token → next() called', r.nextCalled === true && r.status === 200);

  console.log('▶ 5) Opt-out via denylist:false → middleware ignores Redis');
  const mwNoList = createAuthMiddleware({ denylist: false });
  r = await run(mwNoList, token); // still revoked in Redis, but bypassed
  check('denylist:false → revoked token still passes', r.nextCalled === true);

  console.log('▶ 6) Fail-CLOSED on Redis unreachable');
  // Reset the singleton + point at a port nothing is listening on. The next
  // isRevoked() must return TRUE (fail CLOSED) so the middleware rejects.
  await closeDenylist();
  const savedPort = process.env.REDIS_PORT;
  const savedUrl = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  process.env.REDIS_PORT = '6399'; // nothing here
  const failClosedResult = await isRevoked('any-jti');
  check('isRevoked() → true when Redis unreachable (fail CLOSED)', failClosedResult === true);
  // Restore + reset singleton so teardown can quit cleanly.
  await closeDenylist();
  if (savedUrl) process.env.REDIS_URL = savedUrl;
  if (savedPort) process.env.REDIS_PORT = savedPort; else delete process.env.REDIS_PORT;

  console.log('▶ 7) Cleanup the test jti so reruns are clean');
  // Nothing to do — TTL was 60s, will expire; explicit `del` would need exposing.
  // Reruns use a unique JTI per process (Date.now() suffix).

  // Restore Redis env so subsequent assertions hit the real broker again.
  if (savedPort) process.env.REDIS_PORT = savedPort; else delete process.env.REDIS_PORT;
  await closeDenylist();

  console.log('▶ 8) revokeAllUserTokens fan-out — admin force-logout rejects every active jti');
  // Two distinct jtis for the "same user" (simulates two devices). Both should
  // verify on the middleware before fan-out, both should be rejected after.
  const jtiA = `multi-${Date.now()}-a`;
  const jtiB = `multi-${Date.now()}-b`;
  const tokenAA = mintToken(jtiA);
  const tokenBB = mintToken(jtiB);
  const mwFresh = createAuthMiddleware({});
  check('multi-session token A pre-revokeAll → next()', (await run(mwFresh, tokenAA)).nextCalled === true);
  check('multi-session token B pre-revokeAll → next()', (await run(mwFresh, tokenBB)).nextCalled === true);
  // Simulate the fan-out JwtTokenService.revokeAllUserTokens does (no DB here —
  // we're testing the denylist layer's contract, not the SQL).
  await revokeToken(jtiA, 60);
  await revokeToken(jtiB, 60);
  check('multi-session token A post-revokeAll → 401', (await run(mwFresh, tokenAA)).status === 401);
  check('multi-session token B post-revokeAll → 401', (await run(mwFresh, tokenBB)).status === 401);

  console.log('▶ 9) Refresh rotation — old jti is rejected cross-service within 100ms');
  // Models F-MED-2 fix: JwtTokenService.refreshTokens fans the rotated-out
  // jti to the denylist. Here we exercise the contract (the denylist write
  // itself + the middleware read on the SAME jti) and assert the rejection
  // lands within 100ms — the SLA the cross-service revocation story relies
  // on. The producer (JwtTokenService.refreshTokens) is verified separately
  // via the curl evidence in docs/qa-reports/post-fix/FIX-3-validation.md.
  const rotJti = `rotated-${Date.now()}`;
  const rotToken = mintToken(rotJti);
  const mwRot = createAuthMiddleware({});
  check('pre-rotation token → next()', (await run(mwRot, rotToken)).nextCalled === true);
  const t0 = Date.now();
  await revokeToken(rotJti, 60); // simulates the fan-out in refreshTokens()
  const rotResult = await run(mwRot, rotToken);
  const rotElapsed = Date.now() - t0;
  check(`post-rotation token → 401 (took ${rotElapsed}ms, budget 100ms)`,
    rotResult.status === 401 && rotResult.nextCalled === false && rotElapsed < 100);

  console.log('▶ 10) Password reset → every active jti rejected within 100ms');
  // Models F-MED-1 fix: AuthController.confirmPasswordReset calls
  // revokeAllUserTokens, which fans every jti to the denylist. Simulate two
  // active sessions for one user, run the same fan-out, assert both die
  // within the SLA. Mirrors the multi-session shape that real users have
  // (laptop + phone + leaked attacker token).
  const pwJtiA = `pw-${Date.now()}-a`;
  const pwJtiB = `pw-${Date.now()}-b`;
  const pwTokA = mintToken(pwJtiA);
  const pwTokB = mintToken(pwJtiB);
  const mwPw = createAuthMiddleware({});
  check('pre-reset token A → next()', (await run(mwPw, pwTokA)).nextCalled === true);
  check('pre-reset token B → next()', (await run(mwPw, pwTokB)).nextCalled === true);
  const pwT0 = Date.now();
  await Promise.all([revokeToken(pwJtiA, 60), revokeToken(pwJtiB, 60)]);
  const [pwA, pwB] = await Promise.all([run(mwPw, pwTokA), run(mwPw, pwTokB)]);
  const pwElapsed = Date.now() - pwT0;
  check(`post-reset both tokens → 401 (took ${pwElapsed}ms, budget 100ms)`,
    pwA.status === 401 && pwB.status === 401 && pwElapsed < 100);

  console.log('▶ 11) POST /logout-all → fresh middleware on every "service" rejects within 100ms');
  // Models F-HIGH-2 + cross-service contract: the logout-all route on
  // accounts-api fans every jti to Redis, then EVERY other service (each
  // running its own createAuthMiddleware) rejects on the next request.
  // Construct three separate middlewares to model agents-api, workspaces-api,
  // runtime-api; verify all three reject within the SLA after one fan-out.
  const laJti = `logout-all-${Date.now()}`;
  const laTok = mintToken(laJti);
  const mwAgents = createAuthMiddleware({});
  const mwWorkspaces = createAuthMiddleware({});
  const mwRuntime = createAuthMiddleware({});
  check('pre-logout-all agents-api accepts', (await run(mwAgents, laTok)).nextCalled === true);
  check('pre-logout-all workspaces-api accepts', (await run(mwWorkspaces, laTok)).nextCalled === true);
  check('pre-logout-all runtime-api accepts', (await run(mwRuntime, laTok)).nextCalled === true);
  const laT0 = Date.now();
  await revokeToken(laJti, 60); // logoutAll → revokeAllUserTokens → fan-out
  const [la1, la2, la3] = await Promise.all([
    run(mwAgents, laTok),
    run(mwWorkspaces, laTok),
    run(mwRuntime, laTok)
  ]);
  const laElapsed = Date.now() - laT0;
  check(`post-logout-all all 3 services → 401 (took ${laElapsed}ms, budget 100ms)`,
    la1.status === 401 && la2.status === 401 && la3.status === 401 && laElapsed < 100);

  await closeDenylist();
  console.log(failures === 0 ? '\n✅ revocation denylist PASSED' : `\n❌ ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('revocation-test crashed:', e);
  closeDenylist().finally(() => process.exit(2));
});
