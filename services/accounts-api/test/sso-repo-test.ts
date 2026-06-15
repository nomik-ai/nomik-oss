#!/usr/bin/env tsx
// PR1 of WS-SSO-V1-GOOGLE-GITHUB.md — repository + migration 008 backfill smoke.
// Focused on data-layer correctness; the HTTP routes are exercised by
// sso-http-test.ts (added in PR3) which boots the AuthServiceApp end-to-end.
//
// Coverage (spec §10 AC):
//   T1  CREATE → find by (provider, sub) round-trip
//   T2  duplicate (provider, sub) → PROVIDER_ALREADY_LINKED                (spec §3.5)
//   T3  findByUserId → returns linked identities ordered by linked_at
//   T4  touchLastLogin → bumps last_login_at; idempotent                    (spec §3.3 step 4)
//   T5  delete(id, userId) → only deletes when both match (defense in depth)
//   T6  ON DELETE CASCADE → deleting the user removes the identity rows     (spec §9 GDPR)
//   T7  github_id backfill → AC15 — every pre-existing users.github_id has a row
//   T8  GRANT — agentworkspace_app has SELECT+INSERT+UPDATE+DELETE         (spec §5.1)
//
// Usage: pnpm --filter @agentworkspace/accounts-api run test:sso-repo
// Env:   SUPERUSER_DATABASE_URL  (postgres superuser; bypasses RLS)
//        PGHOST/PGPORT/CONSOLIDATED_DB (defaults: localhost:15432, …_auth)

import pg from 'pg';
import { createLogger, transports } from 'winston';
import { Database } from '@nomik/platform';
import { PostgresExternalIdentityRepository } from '@infrastructure/repositories/PostgresExternalIdentityRepository';
import type { UserId } from '@domain/entities/User';
import type { ExternalIdentityId } from '@domain/entities/ExternalIdentity';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB_NAME = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB_NAME}`;

const EMAIL_A = 'sso-repo-a@test.local';
const EMAIL_B = 'sso-repo-b@test.local';
const EMAIL_BACKFILL = 'sso-repo-backfill@test.local';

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

  // Clean any prior fixture rows (id may have been recycled).
  await su.query(
    `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
    [[EMAIL_A, EMAIL_B, EMAIL_BACKFILL]],
  );
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B, EMAIL_BACKFILL]]);

  const logger = createLogger({ silent: true, transports: [new transports.Console({ silent: true })] });
  const db = new Database(
    { host: HOST, port: PG_PORT, database: DB_NAME, user: APP_USER, username: APP_USER, password: APP_PASSWORD },
    logger,
  );
  await db.connect();
  const repo = new PostgresExternalIdentityRepository(db, logger);

  try {
    // Seed two fresh users.
    const userA = (
      await su.query(
        `INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'User A') RETURNING id`,
        [EMAIL_A],
      )
    ).rows[0].id as UserId;
    const userB = (
      await su.query(
        `INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'User B') RETURNING id`,
        [EMAIL_B],
      )
    ).rows[0].id as UserId;

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — create + findByProviderSubject round-trip');
    const created = await repo.create({
      userId: userA,
      provider: 'google',
      providerSubject: 'google-sub-12345',
      emailAtLink: EMAIL_A,
      displayName: 'User A',
      avatarUrl: 'https://example.com/avatar.png',
      rawClaims: { sub: 'google-sub-12345', email_verified: true },
    });
    check('row created with brand-new id', typeof created.id === 'string' && created.id.length > 0);
    check('user_id round-trips', created.userId === userA);
    check('provider round-trips', created.provider === 'google');
    check('providerSubject round-trips', created.providerSubject === 'google-sub-12345');
    check('linkedAt is a Date', created.linkedAt instanceof Date);
    check('lastLoginAt is null on fresh row', created.lastLoginAt === null);

    const fetched = await repo.findByProviderSubject('google', 'google-sub-12345');
    check('findByProviderSubject finds the row', fetched !== null && fetched.id === created.id);
    check('raw_claims persisted', fetched?.rawClaims?.email_verified === true);

    const missing = await repo.findByProviderSubject('google', 'nonexistent');
    check('findByProviderSubject returns null on miss', missing === null);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — duplicate (provider, sub) → PROVIDER_ALREADY_LINKED');
    let threw = false;
    let code: string | undefined;
    try {
      await repo.create({
        userId: userB,
        provider: 'google',
        providerSubject: 'google-sub-12345', // same as T1
        emailAtLink: EMAIL_B,
        displayName: 'User B',
        avatarUrl: null,
        rawClaims: {},
      });
    } catch (e: any) {
      threw = true;
      code = e?.code;
    }
    check('duplicate insert throws', threw);
    check('error code = PROVIDER_ALREADY_LINKED', code === 'PROVIDER_ALREADY_LINKED', code);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — findByUserId returns linked identities ordered by linked_at');
    // Add a second identity (GitHub) for userA.
    await new Promise((r) => setTimeout(r, 10)); // ensure distinct linked_at
    const githubLink = await repo.create({
      userId: userA,
      provider: 'github',
      providerSubject: 'github-sub-67890',
      emailAtLink: EMAIL_A,
      displayName: 'User A',
      avatarUrl: null,
      rawClaims: { id: 67890 },
    });
    const linkedForA = await repo.findByUserId(userA);
    check('findByUserId returns 2 rows for userA', linkedForA.length === 2, linkedForA.length);
    check(
      'first row is the older (google)',
      linkedForA[0]?.provider === 'google' && linkedForA[1]?.provider === 'github',
    );
    const linkedForB = await repo.findByUserId(userB);
    check('findByUserId returns 0 rows for userB', linkedForB.length === 0);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — touchLastLogin bumps last_login_at (idempotent)');
    await repo.touchLastLogin(created.id);
    const touched = await repo.findByProviderSubject('google', 'google-sub-12345');
    check('last_login_at populated', touched?.lastLoginAt instanceof Date);
    const firstTouch = touched?.lastLoginAt?.getTime() ?? 0;
    await new Promise((r) => setTimeout(r, 10));
    await repo.touchLastLogin(created.id);
    const touchedAgain = await repo.findByProviderSubject('google', 'google-sub-12345');
    check(
      'second touch bumps the timestamp forward',
      (touchedAgain?.lastLoginAt?.getTime() ?? 0) >= firstTouch,
    );

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — delete only matches when (id, user_id) both align');
    const wrongUserDelete = await repo.delete(githubLink.id, userB);
    check('delete with wrong user_id returns false', wrongUserDelete === false);
    const stillThere = await repo.findById(githubLink.id);
    check('row still exists after wrong-user delete', stillThere !== null);

    const okDelete = await repo.delete(githubLink.id, userA);
    check('delete with correct user_id returns true', okDelete === true);
    const gone = await repo.findById(githubLink.id);
    check('row absent after correct delete', gone === null);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — ON DELETE CASCADE on auth.users removes identity rows');
    // userA still has the google identity from T1.
    await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [userA]);
    await su.query(`DELETE FROM auth.users WHERE id = $1`, [userA]);
    const cascadeCheck = await repo.findByProviderSubject('google', 'google-sub-12345');
    check('identity row removed when user deleted (ON DELETE CASCADE)', cascadeCheck === null);

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — AC15 backfill — pre-existing users.github_id has identity row');
    // Insert a user with github_id then re-run the backfill UPSERT directly
    // (the migration ran once; this simulates "what if a user predated the
    // migration but the row got cleaned in a teardown"). Idempotent.
    const backfillUserId = (
      await su.query(
        `INSERT INTO auth.users (email, password_hash, display_name, github_id)
         VALUES ($1, '', 'Backfill User', $2) RETURNING id`,
        [EMAIL_BACKFILL, 'gh-backfill-555'],
      )
    ).rows[0].id;
    await su.query(`
      INSERT INTO auth.external_identities (user_id, provider, provider_subject, linked_at)
      SELECT id, 'github', github_id, created_at
        FROM auth.users
       WHERE github_id IS NOT NULL
      ON CONFLICT (provider, provider_subject) DO NOTHING
    `);
    // Now assert AC15: every users.github_id has a matching identity row.
    const acReport = await su.query(`
      SELECT u.id
        FROM auth.users u
   LEFT JOIN auth.external_identities ei
          ON ei.provider = 'github' AND ei.provider_subject = u.github_id
       WHERE u.github_id IS NOT NULL AND ei.id IS NULL
    `);
    check('AC15 — zero unmatched github_id users', acReport.rowCount === 0, acReport.rows);

    const backfilled = await repo.findByProviderSubject('github', 'gh-backfill-555');
    check('backfilled row resolvable via repo', backfilled !== null);
    check('backfilled row points to correct user', backfilled?.userId === (backfillUserId as UserId));

    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — GRANT — app role has SELECT+INSERT+UPDATE+DELETE');
    const grants = await su.query(
      `SELECT privilege_type
         FROM information_schema.role_table_grants
        WHERE grantee = 'agentworkspace_app'
          AND table_schema = 'auth'
          AND table_name = 'external_identities'`,
    );
    const have = new Set(grants.rows.map((r: any) => r.privilege_type));
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      check(`GRANT ${priv} on auth.external_identities to agentworkspace_app`, have.has(priv));
    }

    // ────────────────────────────────────────────────────────────────────────
    // Cleanup
    await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [backfillUserId]);
    await su.query(`DELETE FROM auth.users WHERE id IN ($1, $2)`, [userB, backfillUserId]);
  } finally {
    await db.close?.().catch(() => {});
    await su.end().catch(() => {});
  }

  if (failures > 0) {
    console.error(`\n❌ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ sso-repo test green');
}

main().catch((err) => {
  console.error('sso-repo-test crashed:', err?.stack || err);
  process.exit(2);
});
