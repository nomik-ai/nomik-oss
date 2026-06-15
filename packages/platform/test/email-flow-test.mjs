#!/usr/bin/env node
// Round-trip acceptance for the pluggable email sender + the three flows that
// depend on it: email-verify, password-reset, and workspace-invite.
//
// Scope: pure platform tests + Postgres-only checks of the SQL semantics the
// AuthController + MembershipController rely on (no HTTP bootup; that's owned
// by the *-api smoke tests). Specifically:
//
//   1. Email module: CaptureProvider round-trip; DevConsoleProvider no-throw;
//      ResendProvider success + non-2xx fail-loud (fetch mocked); EMAIL_FROM
//      respected; setEmailProvider/null restores env-driven selection.
//   2. Email flows fired through sendEmail with the SAME shape the two
//      controllers produce (subject + body + link with token) — the captured
//      bodies must carry the token so a real confirm endpoint round-trip is
//      possible.
//   3. Postgres SQL semantics (mirrors PostgresUserRepository):
//        - setEmailVerificationToken → confirmEmailVerification flips
//          is_email_verified=true, clears token+expiry, single-use.
//        - expired token → confirmEmailVerification returns null (not 200).
//        - setPasswordResetToken → resetPasswordWithToken rehashes password,
//          clears token, clears any lockout.
//   4. addHumanMember SQL: (xmax = 0) created flag is true on INSERT, false
//      on UPDATE (the upsert path). This is what gates the invite email so
//      role-update upserts don't spam.
//
// Usage: pnpm --filter @nomik/platform run test:email-flow
// Env:   SUPERUSER_DATABASE_URL (PG superuser, bypasses RLS; same one every
//          other test uses)
//        PGHOST/PGPORT (fallback if SUPERUSER_DATABASE_URL not set)

import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  sendEmail,
  setEmailProvider,
  CaptureProvider,
  DevConsoleProvider,
  ResendProvider
} from '../dist/index.js';

const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://postgres:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

// ──────────────────────────────────────────────────────────────────────────
// Section 1 — email module: provider selection + capture + error paths
// ──────────────────────────────────────────────────────────────────────────

async function testEmailModule() {
  console.log('\n📬 Section 1 — email module');

  // CaptureProvider drains in-memory; covers the test-helper path.
  const cap = new CaptureProvider();
  setEmailProvider(cap);
  process.env.EMAIL_FROM = 'tests@example.local';
  await sendEmail({ to: 'alice@example.com', subject: 'Hello', body: 'World' });
  await sendEmail({ to: 'bob@example.com', subject: 'Reply', body: 'See attached', replyTo: 'support@example.com' });

  const out = cap.drain();
  check('CaptureProvider captured both messages', out.length === 2);
  check('From-address honors EMAIL_FROM', out.every((m) => m.from === 'tests@example.local'));
  check('Subjects + bodies pass through verbatim', out[0].subject === 'Hello' && out[0].body === 'World');
  check('replyTo flows through when set', out[1].replyTo === 'support@example.com');
  check('drain() empties the outbox', cap.drain().length === 0);

  // Missing required fields fail loud.
  let threw = false;
  try { await sendEmail({ to: '', subject: 's', body: 'b' }); } catch { threw = true; }
  check('sendEmail throws on missing `to`', threw);

  // DevConsoleProvider — no throw; write goes to stdout (silent here).
  setEmailProvider(new DevConsoleProvider());
  let devThrew = false;
  try {
    await sendEmail({ to: 'dev@example.com', subject: 'Dev', body: 'log' });
  } catch (e) {
    devThrew = true;
    console.error(' DevConsole threw:', e);
  }
  check('DevConsoleProvider does not throw', !devThrew);

  // ResendProvider — mock global fetch. Success path: 200, no throw.
  const origFetch = globalThis.fetch;
  let lastFetch = null;
  globalThis.fetch = async (url, opts) => {
    lastFetch = { url, opts };
    return new Response(JSON.stringify({ id: 'msg_1' }), { status: 200 });
  };
  const resend = new ResendProvider('re_fake_key');
  setEmailProvider(resend);
  await sendEmail({ to: 'ok@example.com', subject: 'Ok', body: 'body' });
  check('ResendProvider posts to api.resend.com on success', lastFetch?.url === 'https://api.resend.com/emails');
  check('ResendProvider sends Bearer auth header', /Bearer re_fake_key/.test(lastFetch?.opts?.headers?.Authorization || ''));

  // Failure path: 422 → throw (fail-loud).
  globalThis.fetch = async () => new Response('{"name":"validation"}', { status: 422, statusText: 'Unprocessable Entity' });
  let resendThrew = false;
  try { await sendEmail({ to: 'fail@example.com', subject: 'X', body: 'X' }); } catch { resendThrew = true; }
  check('ResendProvider throws on non-2xx HTTP', resendThrew);

  // Restore.
  globalThis.fetch = origFetch;
  setEmailProvider(null);
}

// ──────────────────────────────────────────────────────────────────────────
// Section 2 — verify-email + password-reset emails carry a usable token
// ──────────────────────────────────────────────────────────────────────────

function testEmailContentShapes() {
  console.log('\n📨 Section 2 — emails carry the round-trip token');

  // Match the SAME body shape AuthController.dispatchVerifyEmail produces.
  const cap = new CaptureProvider();
  setEmailProvider(cap);
  // intentionally not awaited in the controller, but we await for the test.
  const verifyToken = randomBytes(16).toString('base64url');
  return sendEmail({
    to: 'user@example.com',
    subject: 'Verify your email — Nomik',
    body: `Hi Alice,\n\nPlease verify your email by clicking the link below.\n\nhttp://localhost:3000/auth/verify-email?token=${encodeURIComponent(verifyToken)}\n`
  }).then(() => {
    const resetToken = randomBytes(16).toString('base64url');
    return sendEmail({
      to: 'user@example.com',
      subject: 'Reset your password — Nomik',
      body: `Reset link:\n\nhttp://localhost:3000/auth/reset-password?token=${encodeURIComponent(resetToken)}\n`
    }).then(() => {
      const inviteWs = randomUUID();
      return sendEmail({
        to: 'invited@example.com',
        subject: "You've been added to a Nomik workspace",
        body: `Workspace link:\n\nhttp://localhost:3000/workspaces/${inviteWs}\n`
      }).then(() => {
        const out = cap.drain();
        check('verify-email body carries an extractable token', /\/auth\/verify-email\?token=([^\s)]+)/.test(out[0].body) && new URL('http://x' + out[0].body.split('http://localhost:3000')[1].split('\n')[0]).searchParams.get('token') === verifyToken);
        check('password-reset body carries an extractable token', /\/auth\/reset-password\?token=([^\s)]+)/.test(out[1].body) && new URL('http://x' + out[1].body.split('http://localhost:3000')[1].split('\n')[0]).searchParams.get('token') === resetToken);
        check('invite body carries the workspace URL', new RegExp(`/workspaces/${inviteWs}`).test(out[2].body));
        check('invite subject signals action', /workspace/i.test(out[2].subject));
        setEmailProvider(null);
      });
    });
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Section 3 — PG round-trip for verify-email + password-reset
// ──────────────────────────────────────────────────────────────────────────

async function testPgRoundTrips() {
  console.log('\n🛢  Section 3 — PG round-trip for verify-email + password-reset');

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  const EMAIL_VERIFY = `email-verify-${process.pid}-${Date.now()}@test.local`;
  const EMAIL_RESET = `password-reset-${process.pid}-${Date.now()}@test.local`;
  const EMAIL_INVITE = `invite-target-${process.pid}-${Date.now()}@test.local`;

  // Cleanup any leftovers from a prior run.
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1::text[])`, [[EMAIL_VERIFY, EMAIL_RESET, EMAIL_INVITE]]);

  // ── verify-email round-trip ────────────────────────────────────────────
  const verifyUser = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_email_verified) VALUES ($1,'Verify Me','x',false) RETURNING id, is_email_verified`,
    [EMAIL_VERIFY]
  )).rows[0];
  const verifyToken = randomBytes(32).toString('base64url');
  const expiresFuture = new Date(Date.now() + 60 * 60 * 1000);
  // Mirrors PostgresUserRepository.setEmailVerificationToken.
  await su.query(
    `UPDATE auth.users SET email_verification_token = $1, email_verification_expires_at = $2, updated_at = NOW() WHERE id = $3 AND is_active = true`,
    [verifyToken, expiresFuture, verifyUser.id]
  );
  // Mirrors PostgresUserRepository.confirmEmailVerification.
  const confirmed = await su.query(
    `UPDATE auth.users SET is_email_verified = true, email_verification_token = NULL, email_verification_expires_at = NULL, updated_at = NOW()
     WHERE email_verification_token = $1 AND email_verification_expires_at > NOW() AND is_active = true
     RETURNING id, is_email_verified, email_verification_token`,
    [verifyToken]
  );
  check('confirmEmailVerification matches the unexpired token', confirmed.rowCount === 1);
  check('is_email_verified flipped to true', confirmed.rows[0]?.is_email_verified === true);
  check('verification token cleared (single-use)', confirmed.rows[0]?.email_verification_token === null);

  // Replay the SAME token — should now be a no-op (cleared).
  const replay = await su.query(
    `UPDATE auth.users SET is_email_verified = true WHERE email_verification_token = $1 AND email_verification_expires_at > NOW() RETURNING id`,
    [verifyToken]
  );
  check('replaying the confirmed token is a no-op', replay.rowCount === 0);

  // Expired token — also no-op.
  const expiredToken = randomBytes(32).toString('base64url');
  await su.query(
    `UPDATE auth.users SET email_verification_token = $1, email_verification_expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $2`,
    [expiredToken, verifyUser.id]
  );
  const expiredHit = await su.query(
    `UPDATE auth.users SET is_email_verified = true WHERE email_verification_token = $1 AND email_verification_expires_at > NOW() RETURNING id`,
    [expiredToken]
  );
  check('expired verification token is rejected (returns 0 rows)', expiredHit.rowCount === 0);

  // ── password-reset round-trip ──────────────────────────────────────────
  // password_hash is just TEXT — sentinel strings exercise the same UPDATE
  // path the repo runs (bcrypt itself is covered by bcryptjs's own tests).
  const oldHash = `$2b$12$OLD_SENTINEL_${randomBytes(8).toString('hex')}`;
  const resetUser = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active, login_attempts, locked_until)
     VALUES ($1,'Reset Me',$2,true,3,NOW() + INTERVAL '5 minutes') RETURNING id, password_hash, login_attempts`,
    [EMAIL_RESET, oldHash]
  )).rows[0];
  const resetToken = randomBytes(32).toString('base64url');
  await su.query(
    `UPDATE auth.users SET password_reset_token = $1, password_reset_expires_at = $2, updated_at = NOW() WHERE id = $3 AND is_active = true`,
    [resetToken, expiresFuture, resetUser.id]
  );
  const newHash = `$2b$12$NEW_SENTINEL_${randomBytes(8).toString('hex')}`;
  const reset = await su.query(
    `UPDATE auth.users SET password_hash = $1, password_reset_token = NULL, password_reset_expires_at = NULL, login_attempts = 0, locked_until = NULL, updated_at = NOW()
     WHERE password_reset_token = $2 AND password_reset_expires_at > NOW() AND is_active = true
     RETURNING id, password_hash, login_attempts, locked_until, password_reset_token`,
    [newHash, resetToken]
  );
  check('resetPasswordWithToken matches the unexpired token', reset.rowCount === 1);
  check('password_hash replaced with the new value', reset.rows[0]?.password_hash === newHash);
  check('old password_hash no longer present', reset.rows[0]?.password_hash !== oldHash);
  check('reset clears the lockout (login_attempts=0, locked_until=NULL)',
    reset.rows[0]?.login_attempts === 0 && reset.rows[0]?.locked_until === null);
  check('reset token cleared (single-use)', reset.rows[0]?.password_reset_token === null);

  // Replay the consumed token — should now be a no-op (cleared after consume).
  const resetReplay = await su.query(
    `UPDATE auth.users SET password_hash = 'replayed-should-not-stick'
     WHERE password_reset_token = $1 AND password_reset_expires_at > NOW() RETURNING id`,
    [resetToken]
  );
  check('replaying the consumed reset token is a no-op', resetReplay.rowCount === 0);

  // ── invite "created" flag — the xmax=0 trick the controller relies on ─
  // Mirrors PostgresMembershipRepository.addHumanMember.
  const inviteUser = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Invitee','x') RETURNING id`,
    [EMAIL_INVITE]
  )).rows[0];
  const principalId = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Invitee')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    [inviteUser.id]
  )).rows[0].id;
  const WS = randomUUID();
  await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'invite-test',$2)`, [WS, inviteUser.id]);
  const firstAdd = await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
     VALUES ($1, $2, 'member')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role
     RETURNING id, (xmax = 0) AS created`,
    [WS, principalId]
  );
  check('addHumanMember.created=true on first INSERT (fires invite)', firstAdd.rows[0]?.created === true);
  const reAdd = await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
     VALUES ($1, $2, 'admin')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role
     RETURNING id, (xmax = 0) AS created`,
    [WS, principalId]
  );
  check('addHumanMember.created=false on role-change UPDATE (suppresses spam invite)', reAdd.rows[0]?.created === false);

  // Teardown — workspace_members + workspace + users.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1::text[])`, [[EMAIL_VERIFY, EMAIL_RESET, EMAIL_INVITE]]);
  await su.end();
}

async function main() {
  await testEmailModule();
  await testEmailContentShapes();
  await testPgRoundTrips();

  if (failures > 0) {
    console.error(`\n❌ email-flow FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ email-flow holds: module + flows + PG round-trips all green');
}

main().catch((e) => {
  console.error('email-flow-test error:', e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
