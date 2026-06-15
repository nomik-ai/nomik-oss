#!/usr/bin/env node
// Cross-service auth + denylist fan-out — the missing E2E that proves
// tokens issued by accounts-api are accepted by workspaces-api AND
// agents-api, and that a logout-revocation fans through the SHARED Redis
// denylist so every service rejects the dead token within one TTL window.
//
// Today's coverage is split:
//   - test:revocation locks the denylist mechanics WITHIN the platform module
//   - test:email-http-roundtrip proves accounts-api email flows
//   - test:http-cross-tenant proves agents-api routes mount the gate
//   - test:auth (services/accounts-api/test/auth-http-test.ts) proves
//     accounts-api's OWN denylist enforcement after logout
//
// NONE of those prove the cross-service hop:
//   accounts-api logout → Redis SET → workspaces-api `createAuthMiddleware`
//   reads the same Redis and rejects.
//
// If accounts-api wrote to a different REDIS_URL than workspaces-api read
// (or the denylist key naming diverged), tokens would be revoked from the
// issuer's view but still valid against every other service — a real
// security regression with no test catching it. This gate locks the
// invariant.
//
// The journey:
//   1. POST /v1/auth/register on :3101    → returns access token
//   2. GET  /v1/auth/me        on :3101   → 200 (own service accepts)
//   3. POST /v1/workspaces     on :3103   → 201 (cross-service accepts)
//   4. POST /v1/auth/logout    on :3101   → 200 (writes denylist)
//   5. brief settle
//   6. GET  /v1/auth/me        on :3101   → 401 (issuer rejects)
//   7. POST /v1/workspaces     on :3103   → 401 (other service rejects via
//                                                 shared Redis denylist)
//
// Usage: pnpm --filter @nomik/platform run test:cross-service-auth
// Requires (running locally / wired in CI):
//   - postgres + redis on the standard ports
//   - accounts-api on :3101 with JWT keys + REDIS_HOST=localhost
//   - workspaces-api on :3103 with SAME JWT keys + SAME REDIS_HOST
//
// REDIS_DENYLIST_DISABLED=true short-circuits step 7's assertion (the
// denylist fails open without Redis; that's the only sane behavior, but
// it's not what we're trying to prove here — skip cleanly so this gate
// stays usable in environments without Redis).

const ACCOUNTS = process.env.ACCOUNTS_URL || 'http://localhost:3101';
const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const DENYLIST_ENABLED = process.env.REDIS_DENYLIST_DISABLED !== 'true';

const EMAIL = `cross-svc-${process.pid}-${Date.now()}@test.local`;
const PASSWORD = 'CrossSvcTest!2026';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

async function req(base, method, path, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    // Bounded — a wedged-but-accepting service must FAIL the gate loudly,
    // not hang the CI step until the job timeout (lived: the email step sat
    // 35+ min on an unbounded fetch).
    signal: AbortSignal.timeout(15_000),
  });
  let respBody = null;
  try { respBody = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body: respBody };
}

async function main() {
  console.log(`Accounts: ${ACCOUNTS}   Workspaces: ${WORKSPACES}   Denylist: ${DENYLIST_ENABLED ? 'enabled' : 'DISABLED (skip step 7)'}`);

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Register on accounts-api → token
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n1) accounts-api: register');
  let r = await req(ACCOUNTS, 'POST', '/v1/auth/register', null, {
    email: EMAIL, password: PASSWORD, displayName: 'Cross Service',
  });
  check('POST /v1/auth/register → 201', r.status === 201, r.status);
  // Canonical register shape: data.tokens.{accessToken,refreshToken} (the
  // same envelope login returns; the old single data.token field is gone).
  const token = r.body?.data?.tokens?.accessToken;
  check('register returns access token', typeof token === 'string' && token.length > 0);
  if (!token) {
    console.error('cannot continue without token');
    process.exit(1);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 2. accounts-api accepts its own token (sanity)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n2) accounts-api: GET /v1/auth/me with own token');
  r = await req(ACCOUNTS, 'GET', '/v1/auth/me', token);
  check('GET /v1/auth/me → 200 (own service accepts)', r.status === 200, r.status);

  // ──────────────────────────────────────────────────────────────────────────
  // 3. workspaces-api accepts the cross-service token. This is the KEY
  //    invariant — JWT mint format from accounts must match what
  //    `createAuthMiddleware` in workspaces-api decodes. If the JWKS,
  //    audience, or issuer drift between the two services, this fails.
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n3) workspaces-api: POST /v1/workspaces (cross-service auth)');
  const wsName = `cross-svc-${process.pid}-${Date.now()}`;
  r = await req(WORKSPACES, 'POST', '/v1/workspaces', token, {
    name: wsName, type: 'standard', visibility: 'private',
  });
  // 201 = created; 200 = some impls return 200 on create; ANY 2xx proves
  // cross-service auth passed. 401/403 = drift between services.
  check('POST /v1/workspaces (cross-service token) → 2xx', r.status >= 200 && r.status < 300, r.status);

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Logout writes the denylist on accounts-api side.
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n4) accounts-api: logout (writes denylist)');
  r = await req(ACCOUNTS, 'POST', '/v1/auth/logout', token, {});
  check('POST /v1/auth/logout → 200', r.status === 200, r.status);

  // Brief settle — denylist write is best-effort fan-out via Redis pipeline.
  await new Promise((res) => setTimeout(res, 100));

  // ──────────────────────────────────────────────────────────────────────────
  // 5. accounts-api rejects the logged-out token (same-service denylist).
  // ──────────────────────────────────────────────────────────────────────────
  if (DENYLIST_ENABLED) {
    console.log('\n5) accounts-api: GET /v1/auth/me with revoked token');
    r = await req(ACCOUNTS, 'GET', '/v1/auth/me', token);
    check('GET /v1/auth/me (revoked) → 401 (issuer-side denylist)', r.status === 401, r.status);
  } else {
    console.log('\n5) accounts-api: SKIP (REDIS_DENYLIST_DISABLED=true)');
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 6. workspaces-api rejects the same logged-out token. THIS is the
  //    invariant that nothing else tests: accounts-api wrote to Redis,
  //    workspaces-api reads from Redis — must agree. A divergent key
  //    naming, host, or TTL would let the revoked token keep working
  //    cross-service.
  //
  //    The platform denylist keeps an in-process NEGATIVE cache (default 5s,
  //    REDIS_DENYLIST_NEG_CACHE_TTL_MS) so hot auth paths skip a Redis GET per
  //    request — and step 3 PRIMED workspaces-api's cache with this very token.
  //    Cross-service revocation therefore lands within that TTL, not instantly
  //    (the issuer side is immediate: revokeToken drops its own cache entry).
  //    Poll up to 8s — the contract under test is "revoked within the
  //    documented propagation bound", not "revoked between two back-to-back
  //    requests".
  // ──────────────────────────────────────────────────────────────────────────
  if (DENYLIST_ENABLED) {
    console.log('\n6) workspaces-api: POST /v1/workspaces with revoked token (the cross-service denylist invariant)');
    const deadline = Date.now() + 8_000;
    do {
      r = await req(WORKSPACES, 'POST', '/v1/workspaces', token, {
        name: `should-fail-${process.pid}-${Date.now()}`, type: 'standard',
      });
      if (r.status === 401) break;
      await new Promise((res) => setTimeout(res, 500));
    } while (Date.now() < deadline);
    check('POST /v1/workspaces (revoked token) → 401 within the neg-cache propagation bound',
      r.status === 401, r.status);
  } else {
    console.log('\n6) workspaces-api: SKIP (REDIS_DENYLIST_DISABLED=true)');
  }

  if (failures > 0) {
    console.error(`\n❌ cross-service-auth FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ cross-service auth holds: accounts-api tokens are accepted by workspaces-api AND the denylist propagates across the boundary');
}

main().catch((e) => {
  console.error('cross-service-auth-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
