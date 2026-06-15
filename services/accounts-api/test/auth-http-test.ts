#!/usr/bin/env tsx
// accounts-api HTTP smoke — in-process boot of AuthServiceApp on a random
// port, then exercises the auth surfaces that today have no service-level
// coverage. Companion to packages/platform/test/email-http-roundtrip-test.mjs
// (which proves the register/verify/reset email flow); this proves the
// non-email half: refresh rotation, logout-all denylist fan-out, profile
// update validation, account-lockout + inactive-account branches, and the
// D45 /v1/me/context-default + /export-personal + /erase-personal endpoints.
//
// Pattern mirrors services/workspaces-api/test/connectors-test.ts:
//   - generate RSA keypair, set as JWT_{PUBLIC,PRIVATE}_KEY pre-import
//   - real Postgres via SUPERUSER seed/teardown
//   - real Redis denylist (REDIS_HOST defaults to localhost; CI provides it).
//     REDIS_DENYLIST_DISABLED=true short-circuits to fail-open — the logout
//     denylist assertions skip in that mode (covered by test:revocation).
//   - JWT minted by the live service via /login; no out-of-band token forging
//
// Usage: pnpm --filter @agentworkspace/accounts-api run test:auth
// Env:   SUPERUSER_DATABASE_URL  (postgres superuser; bypasses RLS for seed)
//        PGHOST/PGPORT/CONSOLIDATED_DB (defaults: localhost:15432, …_auth)
//        REDIS_HOST/REDIS_PORT or REDIS_URL (denylist; optional)

import pg from 'pg';
import crypto from 'crypto';
import nodeHttp from 'http';

// Generate the RSA keypair BEFORE importing the server, since JwtTokenService
// reads JWT_{PUBLIC,PRIVATE}_KEY at construction time (DI container init).
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
// T7's /v1/me/erase-personal mints an s2s token for the workspaces-api
// fan-out; mintServiceToken reads SERVICE_S2S_PRIVATE_KEY with NO fallback.
// Share the test keypair (the reconciler test documents the same pattern).
process.env.SERVICE_S2S_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-at-least-32-chars-long';
// Email provider defaults to 'dev-console' (stdout log, no real send) — fine.
// APP_URL just shows up in the verify link text; doesn't gate test paths.
process.env.APP_URL = process.env.APP_URL || 'http://localhost:3100';
// G-SM-2 — zero the reuse-detection grace so T13 can prove the family-kill
// deterministically without a 10s wait (default 10_000). T1–T12 never replay a
// rotated refresh token, so grace=0 doesn't affect them.
process.env.REFRESH_REUSE_GRACE_MS = '0';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const DENYLIST_ENABLED = process.env.REDIS_DENYLIST_DISABLED !== 'true';

const EMAIL_PRIMARY = 'auth-http-primary@test.local';
const EMAIL_LOCKOUT = 'auth-http-lockout@test.local';
const EMAIL_INACTIVE = 'auth-http-inactive@test.local';
const EMAIL_SESSION = 'auth-http-session@test.local'; // G-SM-2/11/12/13 fixtures
const PASSWORD = 'TestPassword!2026';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean any prior fixture leftovers. Cascade isn't needed — auth.users has
  // no FK in from identity.principals on the user_id side (principals.user_id
  // is the FK target), so we drop principals first then users.
  const emails = [EMAIL_PRIMARY, EMAIL_LOCKOUT, EMAIL_INACTIVE, EMAIL_SESSION];
  await su.query(
    `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
    [emails],
  );
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [emails]);

  // Clear auth.jwt_keys so the service's seedJwtKeys() inserts MY test
  // JWT_{PUBLIC,PRIVATE}_KEY as the active signer at boot. Without this,
  // the service mints tokens with a DB-stored signer (different kid) and
  // the auth middleware falls back to process.env.JWT_PUBLIC_KEY for
  // verify — mismatch → every authed call 401s. CI is fresh per run so
  // doesn't hit this; locally the table has the bootstrap-seeded signer.
  await su.query(`DELETE FROM auth.jwt_keys`).catch(() => {});

  // Stub workspaces-api's s2s personal-erase endpoint — T7's
  // /v1/me/erase-personal fans out over s2s (SECURITY-FIXES Ticket 1) and
  // CI's auth-smoke step boots NO workspaces-api (a dev machine's live :3103
  // answering is exactly the cross-service leak this stub removes). Started
  // BEFORE the server import: the config snapshot reads WORKSPACES_API_URL
  // at first import.
  const s2sStub = nodeHttp.createServer((sreq, sres) => {
    if (sreq.method === 'POST' && /\/v1\/internal\/_s2s\/principals\/.+\/erase-personal-data$/.test(sreq.url ?? '')) {
      sres.writeHead(200, { 'Content-Type': 'application/json' });
      sres.end(JSON.stringify({ data: { bindingsDeleted: 0, vaultRowsDeleted: 0, notificationsDeleted: 0 } }));
      return;
    }
    sres.writeHead(404).end();
  });
  await new Promise<void>((r) => s2sStub.listen(0, '127.0.0.1', () => r()));
  process.env.WORKSPACES_API_URL = `http://127.0.0.1:${(s2sStub.address() as { port: number }).port}`;

  // Boot AuthServiceApp in-process on a random port.
  const { AuthServiceApp } = await import('../src/server');
  const svc = new AuthServiceApp();
  await svc.initialize();
  const server = nodeHttp.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const req = async (method: string, path: string, token: string | null, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  try {
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Register: happy path produces an active user + access token.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — register: happy path');
    let r = await req('POST', '/v1/auth/register', null, {
      email: EMAIL_PRIMARY, password: PASSWORD, displayName: 'Auth Primary',
    });
    check('POST /v1/auth/register → 201', r.status === 201, r.status);
    // accounts-api wraps as { data: { user, tokens: {...} } } — `tokens` not `token`.
    const t1 = (await r.json()) as { data?: { user?: { id: string; email: string }; tokens?: { accessToken?: string } } };
    check('register response carries user + accessToken',
      !!t1.data?.user?.id && !!t1.data?.tokens?.accessToken);
    check('user.email round-trips', t1.data?.user?.email === EMAIL_PRIMARY);
    // Hold the register access token aside — its session is never touched by
    // T3's refresh (which revokes the LOGIN session), so it stays valid for
    // every T5–T8 authenticated assertion below. This is the "long-lived
    // session" pattern an SPA holds while it rotates a sibling.
    const registerTok = t1.data!.tokens!.accessToken!;

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Login: happy path returns access + refresh token.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — login: happy path returns access + refresh');
    r = await req('POST', '/v1/auth/login', null, { email: EMAIL_PRIMARY, password: PASSWORD });
    check('POST /v1/auth/login → 200', r.status === 200, r.status);
    const t2 = (await r.json()) as { data?: { tokens?: { accessToken: string; refreshToken: string } } };
    check('login carries both access + refresh tokens',
      !!t2.data?.tokens?.accessToken && !!t2.data?.tokens?.refreshToken);
    const accessTok = t2.data!.tokens!.accessToken;
    const refreshTok = t2.data!.tokens!.refreshToken;

    // ────────────────────────────────────────────────────────────────────────
    // T3 — Refresh rotation: /refresh returns a new pair, and the new access
    //      token works against an authed endpoint.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — refresh: rotation issues a fresh access token');
    r = await req('POST', '/v1/auth/refresh', null, { refreshToken: refreshTok });
    check('POST /v1/auth/refresh → 200', r.status === 200, r.status);
    const t3 = (await r.json()) as { data?: { tokens?: { accessToken: string; refreshToken: string } } };
    check('refresh response carries new access + refresh',
      !!t3.data?.tokens?.accessToken && !!t3.data?.tokens?.refreshToken);
    check('rotated access token differs from original', t3.data?.tokens?.accessToken !== accessTok);
    const rotatedAccess = t3.data!.tokens!.accessToken;
    // Rotation lifecycle invariants:
    //   1. NEW rotated token must authenticate (proves a fresh session was
    //      created and findByAccessToken can find it by token_hash).
    //   2. OLD login token MUST be 401 — refresh REVOKES its source session
    //      (post-N3 race detector check). Without this assertion an attacker
    //      who steals the OLD token retains access after a legit refresh.
    //   3. The REGISTER session (a sibling that wasn't rotated) stays valid —
    //      refresh only revokes its OWN source, not every session for the user.
    r = await req('GET', '/v1/auth/me', rotatedAccess);
    check('rotated access token authenticates → 200 (rotation works end-to-end)',
      r.status === 200, r.status);
    r = await req('GET', '/v1/auth/me', accessTok);
    check('OLD login token after refresh → 401 (source session revoked)',
      r.status === 401, r.status);
    r = await req('GET', '/v1/auth/me', registerTok);
    check('REGISTER session (sibling) still authenticates → 200 (refresh only revokes its own source)',
      r.status === 200, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T4 — Refresh: garbage token rejected (any 4xx; never accidentally 200).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — refresh: invalid token rejected');
    r = await req('POST', '/v1/auth/refresh', null, { refreshToken: 'not-a-real-jwt' });
    check('POST /v1/auth/refresh (garbage) → 4xx', r.status >= 400 && r.status < 500, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — Profile PUT: happy path + 422 short name + 401 unauthed.
    //
    // controller: trim() + minLength 2 (AuthController.updateProfile line 103).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — profile PUT: 200 / 422 / 401');
    r = await req('PUT', '/v1/auth/profile', registerTok, { displayName: 'Renamed Primary' });
    check('PUT /v1/auth/profile (valid) → 200', r.status === 200, r.status);
    const t5 = (await r.json()) as { data?: { user?: { display_name: string } } };
    check('display_name round-trips', t5.data?.user?.display_name === 'Renamed Primary');

    r = await req('PUT', '/v1/auth/profile', registerTok, { displayName: 'X' });
    check('PUT /v1/auth/profile (1 char) → 422', r.status === 422, r.status);

    r = await req('PUT', '/v1/auth/profile', null, { displayName: 'Anything' });
    check('PUT /v1/auth/profile (anon) → 401', r.status === 401, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T6 — /v1/me/context-default GET (default null) + PUT (valid object) +
    //      PUT (missing field → 422) round-trip (D45 personal default).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — context-default: GET / PUT round-trip + 422');
    r = await req('GET', '/v1/me/context-default', registerTok);
    check('GET /v1/me/context-default → 200', r.status === 200, r.status);
    const t6a = (await r.json()) as { data?: { context_default: unknown } };
    check('context_default initially null', t6a.data?.context_default === null);

    // Valid per packages/platform/src/context-prefs/index.ts enums.
    const prefs = { modality: 'chat', detail_level: 'medium', altitude: 'squad' };
    r = await req('PUT', '/v1/me/context-default', registerTok, { context_default: prefs });
    check('PUT /v1/me/context-default (valid prefs) → 200', r.status === 200, r.status);

    r = await req('GET', '/v1/me/context-default', registerTok);
    const t6c = (await r.json()) as { data?: { context_default: { modality?: string } } };
    check('GET after PUT returns persisted modality',
      t6c.data?.context_default?.modality === 'chat', JSON.stringify(t6c.data));

    r = await req('PUT', '/v1/me/context-default', registerTok, { /* missing context_default */ });
    check('PUT /v1/me/context-default (no context_default key) → 422', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T7 — GDPR export + erase personal scope (D45 global facet).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — GDPR export-personal + erase-personal');
    r = await req('GET', '/v1/me/export-personal', registerTok);
    check('GET /v1/me/export-personal → 200', r.status === 200, r.status);
    const t7a = (await r.json()) as { data?: unknown };
    check('export-personal returns a data snapshot', !!t7a.data);

    r = await req('POST', '/v1/me/erase-personal', registerTok, {});
    check('POST /v1/me/erase-personal → 200', r.status === 200,
      r.status === 200 ? r.status : `${r.status} ${await r.text().catch(() => '')}`);

    r = await req('GET', '/v1/me/context-default', registerTok);
    const t7c = (await r.json()) as { data?: { context_default: unknown } };
    check('GET after erase: context_default cleared back to null',
      t7c.data?.context_default === null);

    // ────────────────────────────────────────────────────────────────────────
    // T8 — Logout: token denylisted (subsequent authed call → 401).
    //      Skipped when REDIS_DENYLIST_DISABLED — covered by test:revocation.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — logout: token denylisted (' + (DENYLIST_ENABLED ? 'enabled' : 'SKIP — disabled') + ')');
    r = await req('POST', '/v1/auth/logout', registerTok, {});
    check('POST /v1/auth/logout → 200', r.status === 200, r.status);
    if (DENYLIST_ENABLED) {
      // Brief breathing room — denylist write is async (best-effort fan-out).
      await new Promise((res) => setTimeout(res, 50));
      r = await req('GET', '/v1/auth/me', registerTok);
      check('GET /v1/auth/me with logged-out token → 401', r.status === 401, r.status);
    }

    // ────────────────────────────────────────────────────────────────────────
    // T9 — Logout-all: mint two fresh sessions (login twice), logout-all from
    //      session A, then verify BOTH sessions reject. Proves the per-user
    //      jti fan-out (revokeAllUserTokens). Skipped without Redis denylist.
    // ────────────────────────────────────────────────────────────────────────
    if (DENYLIST_ENABLED) {
      console.log('\nT9 — logout-all: fans denylist across every active session');
      const loginA = await req('POST', '/v1/auth/login', null, { email: EMAIL_PRIMARY, password: PASSWORD });
      const loginB = await req('POST', '/v1/auth/login', null, { email: EMAIL_PRIMARY, password: PASSWORD });
      const sessA = ((await loginA.json()) as { data?: { tokens?: { accessToken: string } } }).data!.tokens!.accessToken;
      const sessB = ((await loginB.json()) as { data?: { tokens?: { accessToken: string } } }).data!.tokens!.accessToken;
      check('two fresh sessions obtained', !!sessA && !!sessB && sessA !== sessB);

      r = await req('POST', '/v1/auth/logout-all', sessA, {});
      // 204 No Content is the documented contract (AuthController.logoutAll:
      // the caller's token is now dead; nothing meaningful to return).
      check('POST /v1/auth/logout-all → 204', r.status === 204, r.status);
      await new Promise((res) => setTimeout(res, 50));

      const checkA = await req('GET', '/v1/auth/me', sessA);
      check('session A (the caller) invalidated after logout-all', checkA.status === 401, checkA.status);
      const checkB = await req('GET', '/v1/auth/me', sessB);
      check('session B (sibling) invalidated after logout-all', checkB.status === 401, checkB.status);
    } else {
      console.log('\nT9 — logout-all: SKIP (Redis denylist disabled)');
    }

    // ────────────────────────────────────────────────────────────────────────
    // T10 — Account lockout: 5 wrong-password logins lock the user; the 6th
    //       attempt (right OR wrong password) gets 423 ACCOUNT_LOCKED. Per
    //       LoginUserUseCase line 74, the lock fires when loginAttempts>=4
    //       BEFORE the increment — so the 5th failure sets lockedUntil and the
    //       6th call returns 423 from the pre-password-verify gate (line 61).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT10 — lockout: 5 bad pw + 6th → 423 ACCOUNT_LOCKED');
    r = await req('POST', '/v1/auth/register', null, {
      email: EMAIL_LOCKOUT, password: PASSWORD, displayName: 'Lockout',
    });
    check('register lockout user → 201', r.status === 201, r.status);
    for (let i = 1; i <= 5; i++) {
      const lr = await req('POST', '/v1/auth/login', null, { email: EMAIL_LOCKOUT, password: 'wrong-pw' });
      check(`  wrong-pw attempt #${i} → 401`, lr.status === 401, lr.status);
    }
    // 6th attempt — wrong password — must surface lockout (F-LOW-1).
    r = await req('POST', '/v1/auth/login', null, { email: EMAIL_LOCKOUT, password: 'wrong-pw' });
    check('wrong-pw attempt #6 (post-lockout) → 423 ACCOUNT_LOCKED', r.status === 423, r.status);
    // 7th attempt — right password — STILL locked (gate runs before verify).
    r = await req('POST', '/v1/auth/login', null, { email: EMAIL_LOCKOUT, password: PASSWORD });
    check('right-pw post-lockout → 423 (gate fires pre-verify)', r.status === 423, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T11 — Inactive account: flip is_active=false in DB, login → 403.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT11 — inactive account: 403 ACCOUNT_INACTIVE');
    r = await req('POST', '/v1/auth/register', null, {
      email: EMAIL_INACTIVE, password: PASSWORD, displayName: 'Inactive',
    });
    check('register inactive user → 201', r.status === 201, r.status);
    await su.query(`UPDATE auth.users SET is_active = false WHERE email = $1`, [EMAIL_INACTIVE]);
    r = await req('POST', '/v1/auth/login', null, { email: EMAIL_INACTIVE, password: PASSWORD });
    check('login on inactive account → 403 ACCOUNT_INACTIVE', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T12 — Anon baselines for the /me/* surfaces (defense-in-depth).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT12 — anon baselines on /me/*');
    check('anon → GET /v1/me/context-default → 401',
      (await req('GET', '/v1/me/context-default', null)).status === 401);
    check('anon → PUT /v1/me/context-default → 401',
      (await req('PUT', '/v1/me/context-default', null, { context_default: null })).status === 401);
    check('anon → GET /v1/me/export-personal → 401',
      (await req('GET', '/v1/me/export-personal', null)).status === 401);
    check('anon → POST /v1/me/erase-personal → 401',
      (await req('POST', '/v1/me/erase-personal', null, {})).status === 401);

    // ────────────────────────────────────────────────────────────────────────
    // T13 — Refresh reuse-detection (RFC 9700 / G-SM-2): replaying an already-
    //       rotated refresh token (grace=0 in this test) is theft → the WHOLE
    //       family is revoked, so the legit successor dies too.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT13 — refresh reuse-detection: replay rotated token kills the family');
    r = await req('POST', '/v1/auth/register', null, { email: EMAIL_SESSION, password: PASSWORD, displayName: 'Session Fixtures' });
    check('register session-fixture user → 201', r.status === 201, r.status);
    const sLogin = await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: PASSWORD });
    const rt1 = ((await sLogin.json()) as { data?: { tokens?: { refreshToken: string } } }).data!.tokens!.refreshToken;
    r = await req('POST', '/v1/auth/refresh', null, { refreshToken: rt1 });
    check('first refresh (rt1 → rt2) → 200', r.status === 200, r.status);
    const rt2 = ((await r.json()) as { data?: { tokens?: { refreshToken: string } } }).data!.tokens!.refreshToken;
    r = await req('POST', '/v1/auth/refresh', null, { refreshToken: rt1 });
    check('replay of rotated rt1 → 401 (reuse detected)', r.status === 401, r.status);
    r = await req('POST', '/v1/auth/refresh', null, { refreshToken: rt2 });
    check('successor rt2 also rejected after family-kill → 401', r.status === 401, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T14 — Change-password (G-SM-12): wrong current → 401; correct → 200 and
    //       tears down every existing session; old pw fails, new pw works.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT14 — change-password: wrong→401, correct tears down sessions');
    const NEW_PW = 'NewPassword!2026';
    const cpTok = ((await (await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: PASSWORD })).json()) as { data?: { tokens?: { accessToken: string } } }).data!.tokens!.accessToken;
    r = await req('POST', '/v1/auth/change-password', cpTok, { currentPassword: 'WRONG', newPassword: NEW_PW });
    check('change-password wrong current → 401', r.status === 401, r.status);
    r = await req('POST', '/v1/auth/change-password', cpTok, { currentPassword: PASSWORD, newPassword: NEW_PW });
    check('change-password correct → 200', r.status === 200, r.status);
    if (DENYLIST_ENABLED) {
      await new Promise((res) => setTimeout(res, 50));
      r = await req('GET', '/v1/auth/me', cpTok);
      check('old session after change-password → 401 (all sessions torn down)', r.status === 401, r.status);
    }
    check('login with OLD password → 401', (await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: PASSWORD })).status === 401);
    check('login with NEW password → 200', (await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: NEW_PW })).status === 200);

    // ────────────────────────────────────────────────────────────────────────
    // T15 — Active-session management (G-SM-13): list devices + revoke one own
    //       session; re-revoke + non-owned id both 404 (ownership-checked).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT15 — sessions: list + revoke own session');
    const g1 = ((await (await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: NEW_PW })).json()) as { data?: { tokens?: { accessToken: string } } }).data!.tokens!.accessToken;
    await req('POST', '/v1/auth/login', null, { email: EMAIL_SESSION, password: NEW_PW }); // a sibling session
    r = await req('GET', '/v1/auth/sessions', g1);
    check('GET /v1/auth/sessions → 200', r.status === 200, r.status);
    const sessions = ((await r.json()) as { data?: { sessions?: Array<{ id: string; current: boolean }> } }).data!.sessions!;
    check('lists ≥2 sessions with a current flag', sessions.length >= 2 && sessions.some((s) => s.current), sessions.length);
    const otherSession = sessions.find((s) => !s.current);
    check('a non-current (sibling) session is present', !!otherSession);
    r = await req('DELETE', `/v1/auth/sessions/${otherSession!.id}`, g1);
    check('DELETE own non-current session → 204', r.status === 204, r.status);
    r = await req('DELETE', `/v1/auth/sessions/${otherSession!.id}`, g1);
    check('DELETE same session again → 404 (no longer active)', r.status === 404, r.status);
    r = await req('DELETE', '/v1/auth/sessions/00000000-0000-0000-0000-000000000000', g1);
    check('DELETE non-owned uuid → 404 (ownership-checked)', r.status === 404, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T16 — BFF cookies (topology B2): login sets the httpOnly aw_at/aw_rt
    //       cookies; the access cookie alone (no Authorization header) authes.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT16 — BFF cookies: Set-Cookie + cookie-only /me');
    const clr = await fetch(`${base}/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: EMAIL_SESSION, password: NEW_PW }),
    });
    check('cookie login → 200', clr.status === 200, clr.status);
    const setCookies: string[] = (clr.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.()
      ?? [clr.headers.get('set-cookie') || ''];
    const cookieBlob = setCookies.join(' ; ');
    check('login sets httpOnly aw_at cookie', /aw_at=.+/i.test(cookieBlob) && /HttpOnly/i.test(cookieBlob), cookieBlob.slice(0, 80));
    check('aw_rt cookie is path-scoped to /v1/auth/refresh', /aw_rt=[^;]+;[^,]*Path=\/v1\/auth\/refresh/i.test(cookieBlob));
    const awAt = (cookieBlob.match(/aw_at=([^;]+)/) || [])[1];
    const meByCookie = await fetch(`${base}/v1/auth/me`, { headers: { Cookie: `aw_at=${awAt}` } });
    check('cookie-only /v1/auth/me (no Authorization) → 200', meByCookie.status === 200, meByCookie.status);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await su.query(
      `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
      [emails],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [emails]);
    // Clear the test-keypair we seeded at setup. If left in place, a shared
    // dev DB would have accounts-api continuing to sign with the test
    // keypair (DB-cached signer) until the operator restarts accounts-api
    // — breaking cross-service auth for any QA / FE session that mints a
    // token AFTER this test runs against the .env's canonical keypair.
    // After this clear, accounts-api re-seeds from canonical env on next
    // boot. CI is fresh-DB per run so unaffected either way.
    await su.query(`DELETE FROM auth.jwt_keys`).catch(() => {});
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ accounts-api HTTP smoke FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ accounts-api HTTP smoke holds: refresh rotation, logout-all denylist, profile, /me/context-default, lockout, inactive all locked');
  // Explicit success exit — the in-process service boot leaves live handles
  // (platform Redis clients / PG pools with keepalive) that hold the event
  // loop open after every check passes; relying on natural exit hangs the CI
  // step until the job timeout. Same convention as the other service-boot
  // gates (pool-e2e / c6-erase-guard / gdpr / cross-tenant-channels).
  s2sStub.close();
  process.exit(0);
}

main().catch((e) => {
  console.error('auth-http-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
