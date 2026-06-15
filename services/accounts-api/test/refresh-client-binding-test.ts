#!/usr/bin/env tsx
// Refresh-token CLIENT-BINDING smoke (RFC 9700, BROWSER-EXTENSION-RELAY §5).
//
// auth.sessions.client_id (migration 020) pins a refresh family to the client
// that minted it: 'web_bff' for the first-party cookie flow, 'browser_extension'
// for the OAuth public client. JwtTokenService.refreshTokens is passed the
// PRESENTING client's id and MUST reject — and revoke the whole family, same
// kill-switch as reuse-detection — any refresh whose session was minted by a
// different client. This proves the cross-client refresh is rejected in BOTH
// directions and that same-client refresh still rotates cleanly.
//
// Exercises JwtTokenService directly against real Postgres (no HTTP server, no
// JWKS keyring → env-PEM mode). Pattern mirrors test/sso-repo-test.ts (real PG
// via superuser seed/teardown) + test/auth-http-test.ts (RSA keypair generated
// pre-import). Redis denylist is short-circuited (REDIS_DENYLIST_DISABLED) so the
// family-kill fan-out is a no-op fail-open — the DB revocation is the assertion.
//
// Usage: pnpm --filter @agentworkspace/accounts-api run test:refresh-client-binding
// Env:   SUPERUSER_DATABASE_URL (postgres superuser); PGHOST/PGPORT/CONSOLIDATED_DB

// Side-effect-free static imports only. The accounts-api modules
// (JwtTokenService et al.) transitively load @config/environment, which
// zod-validates the FULL service config at module-load (jwt.* PEMs required) and
// reads REFRESH_REUSE_GRACE_MS — so they're DYNAMICALLY imported inside main()
// AFTER the env block runs (same pattern as test/auth-http-test.ts, which can't
// statically import ../src/server for the same reason).
import pg from 'pg';
import crypto from 'crypto';
import { createLogger, transports } from 'winston';
import { Database } from '@nomik/platform';

// PEMs reused for the env config (config loader) + the direct constructor.
const { privateKey: PRIVATE_PEM, publicKey: PUBLIC_PEM } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PRIVATE_KEY = process.env.JWT_PRIVATE_KEY || PRIVATE_PEM;
process.env.JWT_PUBLIC_KEY = process.env.JWT_PUBLIC_KEY || PUBLIC_PEM;
// Fail-open the denylist so the family-kill fan-out doesn't need Redis (the DB
// revocation is what we assert). G-SM-2 grace=0 keeps the (unrelated) reuse path
// deterministic, though this test never replays within grace.
process.env.REDIS_DENYLIST_DISABLED = 'true';
process.env.REFRESH_REUSE_GRACE_MS = process.env.REFRESH_REUSE_GRACE_MS || '0';

const EXTENSION_CLIENT_ID = 'browser_extension';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB_NAME = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB_NAME}`;

const EMAIL = 'refresh-client-binding@test.local';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

async function main() {
  // Dynamic — loads @config/environment AFTER the env block above.
  const { JwtTokenService } = await import('../src/infrastructure/services/JwtTokenService');
  const { PostgresSessionRepository } = await import('../src/infrastructure/repositories/PostgresSessionRepository');
  const { PostgresUserRepository } = await import('../src/infrastructure/repositories/PostgresUserRepository');
  const { WEB_BFF_CLIENT_ID } = await import('../src/infrastructure/oauth/oauthClients');

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Fresh fixture user (sessions FK auth.sessions.user_id → auth.users.id).
  await su.query(`DELETE FROM auth.sessions WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`, [EMAIL]);
  await su.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`, [EMAIL]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);
  const userId = (
    await su.query(
      `INSERT INTO auth.users (email, password_hash, display_name, is_active, is_email_verified)
       VALUES ($1, '', 'Binding Tester', true, true) RETURNING id`,
      [EMAIL],
    )
  ).rows[0].id as string;

  const logger = createLogger({ silent: true, transports: [new transports.Console({ silent: true })] });
  const db = new Database(
    { host: HOST, port: PG_PORT, database: DB_NAME, user: APP_USER, username: APP_USER, password: APP_PASSWORD },
    logger,
  );
  await db.connect();

  const sessions = new PostgresSessionRepository(db, logger);
  const users = new PostgresUserRepository(db, logger);
  const jwt = new JwtTokenService(
    {
      accessTokenPrivateKey: PRIVATE_PEM,
      accessTokenPublicKey: PUBLIC_PEM,
      accessTokenExpiresIn: '15m',
      refreshTokenExpiresIn: '7d',
      issuer: 'agentworkspace-auth',
      audience: 'agentworkspace',
    },
    sessions,
    users,
    null, // env-PEM mode (no DB keyring)
    logger,
  );

  const user = await users.findById(userId);

  // How many of THIS family's sessions are still live (is_revoked=false)?
  const familyLive = async (familyId: string): Promise<number> =>
    parseInt(
      (await su.query(`SELECT count(*)::int AS n FROM auth.sessions WHERE family_id = $1 AND is_revoked = false`, [familyId]))
        .rows[0].n,
      10,
    );
  const clientIdOf = async (sessionId: string): Promise<string> =>
    (await su.query(`SELECT client_id FROM auth.sessions WHERE id = $1`, [sessionId])).rows[0]?.client_id;

  try {
    // ── T1 — mint stamps client_id ──────────────────────────────────────────
    console.log('\nT1 — generateTokenPair stamps the minting client_id');
    const webPair = await jwt.generateTokenPair(user!, WEB_BFF_CLIENT_ID);
    const extPair = await jwt.generateTokenPair(user!, EXTENSION_CLIENT_ID);
    check('web session stamped web_bff', (await clientIdOf(webPair.sessionId)) === WEB_BFF_CLIENT_ID);
    check('extension session stamped browser_extension', (await clientIdOf(extPair.sessionId)) === EXTENSION_CLIENT_ID);

    // Capture each session's family for the revoke assertions below.
    const webFamily = (await su.query(`SELECT family_id FROM auth.sessions WHERE id = $1`, [webPair.sessionId])).rows[0].family_id as string;
    const extFamily = (await su.query(`SELECT family_id FROM auth.sessions WHERE id = $1`, [extPair.sessionId])).rows[0].family_id as string;

    // ── T2 — same-client refresh rotates cleanly ─────────────────────────────
    console.log('\nT2 — same-client refresh rotates (web RT presented by web_bff)');
    const rotated = await jwt.refreshTokens(webPair.refreshToken, WEB_BFF_CLIENT_ID);
    check('same-client refresh returns a new pair', !!rotated.accessToken && !!rotated.refreshToken);
    check('rotated session inherits the SAME client_id binding', (await clientIdOf(rotated.sessionId)) === WEB_BFF_CLIENT_ID);
    check('rotated session stays in the SAME family', (await su.query(`SELECT family_id FROM auth.sessions WHERE id = $1`, [rotated.sessionId])).rows[0].family_id === webFamily);

    // ── T3 — CROSS-client refresh is REJECTED + revokes the family ───────────
    // Present the extension's RT to the WEB client → mismatch → invalid_grant +
    // the extension family is killed (same as reuse-detection).
    console.log('\nT3 — cross-client refresh rejected (extension RT presented by web_bff)');
    check('extension family is live before the cross-client attempt', (await familyLive(extFamily)) === 1);
    let rejected = false;
    let msg = '';
    try {
      await jwt.refreshTokens(extPair.refreshToken, WEB_BFF_CLIENT_ID);
    } catch (e: any) {
      rejected = true;
      msg = e?.message ?? '';
    }
    check('cross-client refresh THROWS (rejected)', rejected, msg);
    check('rejection is mapped invalid (message begins "Invalid or revoked")', /Token refresh failed: Invalid or revoked/.test(msg), msg);
    check('extension family was REVOKED by the mismatch (family-kill)', (await familyLive(extFamily)) === 0);

    // ── T4 — the INVERSE direction is rejected too ───────────────────────────
    // A fresh web session, presented to the EXTENSION client → rejected + web
    // family killed. (Proves the binding is symmetric, not web-privileged.)
    console.log('\nT4 — inverse cross-client refresh rejected (web RT presented by browser_extension)');
    const web2 = await jwt.generateTokenPair(user!, WEB_BFF_CLIENT_ID);
    const web2Family = (await su.query(`SELECT family_id FROM auth.sessions WHERE id = $1`, [web2.sessionId])).rows[0].family_id as string;
    let rejected2 = false;
    try {
      await jwt.refreshTokens(web2.refreshToken, EXTENSION_CLIENT_ID);
    } catch {
      rejected2 = true;
    }
    check('inverse cross-client refresh THROWS (rejected)', rejected2);
    check('web2 family was REVOKED by the mismatch', (await familyLive(web2Family)) === 0);

    // ── T5 — extension same-client refresh rotates (positive control) ────────
    console.log('\nT5 — extension same-client refresh rotates (extension RT presented by browser_extension)');
    const ext2 = await jwt.generateTokenPair(user!, EXTENSION_CLIENT_ID);
    const extRotated = await jwt.refreshTokens(ext2.refreshToken, EXTENSION_CLIENT_ID);
    check('extension same-client refresh returns a new pair', !!extRotated.accessToken && !!extRotated.refreshToken);
    check('extension rotated session stays bound to browser_extension', (await clientIdOf(extRotated.sessionId)) === EXTENSION_CLIENT_ID);

    void webFamily;
  } finally {
    await su.query(`DELETE FROM auth.sessions WHERE user_id = $1`, [userId]).catch(() => {});
    await su.query(`DELETE FROM auth.users WHERE id = $1`, [userId]).catch(() => {});
    await db.close?.().catch(() => {});
    await su.end().catch(() => {});
  }

  if (failures > 0) {
    console.error(`\n❌ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ refresh-client-binding test green');
}

main().catch((err) => {
  console.error('refresh-client-binding-test crashed:', err?.stack || err);
  process.exit(2);
});
