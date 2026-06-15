#!/usr/bin/env tsx
// PR3 of WS-SSO-V1-GOOGLE-GITHUB.md — HTTP route smoke. Boots AuthServiceApp
// in-process and exercises every SSO route that does NOT need a live IdP
// callback — providers list, start origin validation, state envelope shape,
// authed identities list + unlink behaviour.
//
// The full callback path (id_token verification, auto-link/signup resolution)
// requires nock fixtures against Google's discovery + JWKS + token endpoints;
// it lands in a follow-up alongside `test:sso-callback`.
//
// Usage: pnpm --filter @agentworkspace/accounts-api run test:sso-http

import pg from 'pg';
import crypto from 'crypto';
import nodeHttp from 'http';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-at-least-32-chars-long';
process.env.APP_URL = process.env.APP_URL || 'http://localhost:3100';
process.env.REFRESH_REUSE_GRACE_MS = '0';

// SSO env — must be set BEFORE the server is imported (config/environment.ts
// reads them at module load).
process.env.SSO_GOOGLE_ENABLED = 'true';
process.env.SSO_GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
process.env.SSO_GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
process.env.SSO_OAUTH_STATE_SECRET = 'test-sso-state-secret-32-or-more-chars-padding';
process.env.SSO_ALLOWED_RETURN_ORIGINS = 'http://localhost:3100,http://localhost:3105';
process.env.SSO_DEFAULT_RETURN = 'http://localhost:3100/dashboard';
process.env.SSO_ERROR_PAGE_URL = 'http://localhost:3100/auth/sso/error';
process.env.SSO_CALLBACK_BASE_URL = 'http://localhost:3101';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const EMAIL = 'sso-http@test.local';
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

  // Clean any prior fixture state.
  await su.query(
    `DELETE FROM auth.external_identities WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`,
    [EMAIL],
  );
  await su.query(
    `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`,
    [EMAIL],
  );
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
  await su.query(`DELETE FROM auth.jwt_keys`).catch(() => {});

  const { AuthServiceApp } = await import('../src/server');
  const svc = new AuthServiceApp();
  await svc.initialize();
  const server = nodeHttp.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // Custom request that does NOT follow redirects — we assert the 302.
  const req = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      redirect: 'manual',
    });

  try {
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — GET /v1/auth/sso/providers lists Google');
    let r = await req('GET', '/v1/auth/sso/providers');
    check('200', r.status === 200, r.status);
    const t1Body = (await r.json()) as { data?: { providers?: Array<{ kind: string; displayName: string; mode: string }> } };
    const providers = t1Body.data?.providers ?? [];
    check('contains exactly one provider (google)', providers.length === 1, providers);
    check('kind=google', providers[0]?.kind === 'google');
    check('mode=oidc', providers[0]?.mode === 'oidc');
    check('displayName=Google', providers[0]?.displayName === 'Google');

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — GET /sso/google/start rejects off-allowlist return_to');
    r = await req('GET', `/v1/auth/sso/google/start?return_to=${encodeURIComponent('https://evil.example/x')}`);
    check('302', r.status === 302, r.status);
    const t2Loc = r.headers.get('location') ?? '';
    check('redirect to error page', t2Loc.startsWith('http://localhost:3100/auth/sso/error'), t2Loc);
    check('code=invalid_return_to', /code=invalid_return_to/.test(t2Loc), t2Loc);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — GET /sso/google/start with allowed origin → 302 to Google');
    r = await req('GET', `/v1/auth/sso/google/start?return_to=${encodeURIComponent('http://localhost:3100/dashboard')}`);
    check('302', r.status === 302, r.status);
    const authUrl = r.headers.get('location') ?? '';
    check('redirects to accounts.google.com', authUrl.startsWith('https://accounts.google.com/'), authUrl);

    const u = new URL(authUrl);
    check('carries state query', !!u.searchParams.get('state'));
    check('carries code_challenge', !!u.searchParams.get('code_challenge'));
    check('code_challenge_method=S256', u.searchParams.get('code_challenge_method') === 'S256');
    check('carries nonce', !!u.searchParams.get('nonce'));
    check('client_id matches env', u.searchParams.get('client_id') === process.env.SSO_GOOGLE_CLIENT_ID);
    check('redirect_uri matches callback base', u.searchParams.get('redirect_uri') === 'http://localhost:3101/v1/auth/sso/google/callback');
    check('prompt=select_account', u.searchParams.get('prompt') === 'select_account');
    check('scope includes openid', (u.searchParams.get('scope') ?? '').includes('openid'));
    check('scope includes email', (u.searchParams.get('scope') ?? '').includes('email'));

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — Bad provider kind → error redirect');
    r = await req('GET', `/v1/auth/sso/banana/start?return_to=${encodeURIComponent('http://localhost:3100/dashboard')}`);
    check('302', r.status === 302);
    const t4Loc = r.headers.get('location') ?? '';
    check('redirect to error page with provider_not_enabled', /code=provider_not_enabled/.test(t4Loc), t4Loc);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — GET /sso/identities requires auth');
    r = await req('GET', '/v1/auth/sso/identities');
    check('401', r.status === 401, r.status);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — authed user with no identities → empty list');
    // Register a fresh user to get a token.
    r = await req('POST', '/v1/auth/register', {
      body: { email: EMAIL, password: PASSWORD, displayName: 'SSO HTTP' },
    });
    check('register 201', r.status === 201, r.status);
    const reg = (await r.json()) as { data: { user: { id: string }; tokens: { accessToken: string } } };
    const token = reg.data.tokens.accessToken;

    r = await req('GET', '/v1/auth/sso/identities', { token });
    check('200', r.status === 200, r.status);
    const idsBody = (await r.json()) as { data?: { identities?: unknown[] } };
    check('identities is empty array', Array.isArray(idsBody.data?.identities) && idsBody.data!.identities!.length === 0);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — POST /sso/google/link/start (authed) returns IdP URL');
    r = await req('POST', '/v1/auth/sso/google/link/start', {
      token,
      body: { return_to: 'http://localhost:3100/settings/security' },
    });
    check('200', r.status === 200, r.status);
    const linkBody = (await r.json()) as { data?: { authorizationUrl?: string } };
    const linkUrl = linkBody.data?.authorizationUrl ?? '';
    check('starts with accounts.google.com', linkUrl.startsWith('https://accounts.google.com/'), linkUrl);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — unlink last auth method blocked when password set + only one identity');
    // Insert a Google identity directly so the user has password + one link.
    const insertedId = (
      await su.query(
        `INSERT INTO auth.external_identities
           (user_id, provider, provider_subject, email_at_link, display_name)
         VALUES ($1, 'google', 'fake-sub-T8', $2, 'SSO HTTP')
         RETURNING id`,
        [reg.data.user.id, EMAIL],
      )
    ).rows[0].id;

    r = await req('DELETE', `/v1/auth/sso/identities/${insertedId}`, { token });
    // User HAS a password, so unlink should succeed (LAST_AUTH_METHOD guard
    // only fires when passwordHash=='' AND identities.length <= 1).
    check('204 — unlink succeeds when password also set', r.status === 204, r.status);

    // Now blank the password to simulate an SSO-only account, re-add the
    // identity, then try to unlink — expect 409 LAST_AUTH_METHOD.
    await su.query(`UPDATE auth.users SET password_hash = '' WHERE id = $1`, [reg.data.user.id]);
    const insertedAgain = (
      await su.query(
        `INSERT INTO auth.external_identities
           (user_id, provider, provider_subject, email_at_link, display_name)
         VALUES ($1, 'google', 'fake-sub-T8b', $2, 'SSO HTTP')
         RETURNING id`,
        [reg.data.user.id, EMAIL],
      )
    ).rows[0].id;
    r = await req('DELETE', `/v1/auth/sso/identities/${insertedAgain}`, { token });
    check('409 — last_auth_method blocks unlink', r.status === 409, r.status);
    const blockBody = (await r.json()) as { detail?: string; code?: string; type?: string };
    check(
      'response carries last_auth_method code',
      JSON.stringify(blockBody).toLowerCase().includes('last_auth_method'),
      blockBody,
    );

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT9 — callback with missing state → error redirect');
    r = await req('GET', '/v1/auth/sso/google/callback?code=stub');
    check('302', r.status === 302);
    const t9Loc = r.headers.get('location') ?? '';
    check('code=oauth_state_invalid', /code=oauth_state_invalid/.test(t9Loc), t9Loc);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT10 — callback with IdP access_denied → bounce to defaultReturn');
    r = await req('GET', '/v1/auth/sso/google/callback?error=access_denied');
    check('302', r.status === 302);
    const t10Loc = r.headers.get('location') ?? '';
    check('redirect carries sso_error=access_denied', /sso_error=access_denied/.test(t10Loc), t10Loc);
    check('redirect to default return URL', t10Loc.startsWith('http://localhost:3100/dashboard'), t10Loc);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await su.end().catch(() => {});
  }

  if (failures > 0) {
    console.error(`\n❌ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ sso-http test green');
}

main().catch((err) => {
  console.error('sso-http-test crashed:', err?.stack || err);
  process.exit(2);
});
