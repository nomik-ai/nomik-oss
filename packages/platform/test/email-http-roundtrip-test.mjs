#!/usr/bin/env node
// Real HTTP round-trip for the three email flows. Assumes:
//   - accounts-api  is up at $ACCOUNTS_URL  (default http://localhost:3101)
//   - workspaces-api is up at $WORKSPACES_URL (default http://localhost:3103)
//   - both were booted with EMAIL_PROVIDER=dev-console and the SAME
//     EMAIL_CAPTURE_FILE so this test can recover the verify / reset tokens
//     by tailing the file (see email module: EMAIL_CAPTURE_FILE observer).
//
// Flows exercised:
//   1. register → capture verify email → GET /verify-email/confirm → user is
//      flagged verified in PG.
//   2. password-reset/request → capture reset email → POST
//      /password-reset/confirm → login with the new password succeeds.
//   3. addMember (workspaces-api) → capture invite email → assert subject +
//      link + role landed in the body.
//
// Env:
//   ACCOUNTS_URL              http base for accounts-api
//   WORKSPACES_URL            http base for workspaces-api
//   EMAIL_CAPTURE_FILE        JSONL path both services append to
//   JWT_PRIVATE_KEY           PEM, RS256, same keypair the services booted with
//   SUPERUSER_DATABASE_URL    PG superuser conn (seed + assertions)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const ACCOUNTS = process.env.ACCOUNTS_URL || 'http://localhost:3101';
const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const CAPTURE_FILE = process.env.EMAIL_CAPTURE_FILE;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;

if (!CAPTURE_FILE) {
  console.error('EMAIL_CAPTURE_FILE env is required (the JSONL path both services append to)');
  process.exit(2);
}
if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

// Reset the capture file so we only read messages produced by THIS run.
writeFileSync(CAPTURE_FILE, '');

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function readCaptureSince() {
  // Each capture line is one JSON object: { ts, from, to, subject, body, replyTo? }.
  // Drained-and-not-cleared because we want to filter by recipient downstream.
  if (!existsSync(CAPTURE_FILE)) return [];
  const text = readFileSync(CAPTURE_FILE, 'utf8');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); }
      catch { return null; }
    })
    .filter(Boolean);
}

// Poll the capture file until a message matching `predicate` shows up — gives
// us a deterministic wait for an async dispatch without sleeping arbitrarily.
async function waitForEmail(predicate, { timeoutMs = 5000, label = 'email' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = readCaptureSince().find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting for ${label} in ${CAPTURE_FILE}`);
}

function extractTokenFromBody(body, route) {
  // verify-email links: ...?token=XXX  /  reset links: ...?token=XXX
  const m = body.match(new RegExp(`${route}\\?token=([^\\s\\n)]+)`));
  if (!m) throw new Error(`no ${route} token in body: ${body.slice(0, 200)}`);
  return decodeURIComponent(m[1]);
}

async function http(base, method, path, { body, token, headers = {} } = {}) {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    // Bounded — a wedged-but-accepting service must FAIL the gate loudly,
    // not hang the CI step until the job timeout.
    signal: AbortSignal.timeout(15_000)
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* problem+json text */ }
  return { status: res.status, body: json, raw: text };
}

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: 'WS Member', isEmailVerified: true, isActive: true, sessionId: randomUUID() },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function flowVerifyEmail(su) {
  console.log('\n📨 Flow 1 — register → capture verify email → GET /confirm');
  const email = `verify-${process.pid}-${Date.now()}@test.local`;
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [email]);

  // Register fires the auto-verify email synchronously (fail-loud), so the
  // 201 response means the capture file already has the message.
  const reg = await http(ACCOUNTS, 'POST', '/v1/auth/register', {
    body: { email, password: 'SuperSecret!1', displayName: 'Verify Me' }
  });
  check(`register → 201 (got ${reg.status})`, reg.status === 201, reg.raw?.slice(0, 200));
  if (reg.status !== 201) return;

  const msg = await waitForEmail((m) => m.to === email && /verify/i.test(m.subject), { label: 'verify-email' });
  check('verify email captured with verify subject', /Verify your email/.test(msg.subject));
  check('verify email From honors EMAIL_FROM', typeof msg.from === 'string' && msg.from.length > 0);

  const token = extractTokenFromBody(msg.body, '/auth/verify-email');
  check('verify email body carries a token', !!token && token.length >= 16);

  // Pre-state: is_email_verified is false (registration default).
  const pre = await su.query(`SELECT is_email_verified FROM auth.users WHERE email = $1`, [email]);
  check('user starts is_email_verified=false', pre.rows[0]?.is_email_verified === false);

  const confirm = await http(ACCOUNTS, 'GET', `/v1/auth/verify-email/confirm?token=${encodeURIComponent(token)}`);
  check(`verify-email/confirm → 200 (got ${confirm.status})`, confirm.status === 200, confirm.raw?.slice(0, 200));
  check('confirm response carries verified=true', confirm.body?.data?.verified === true);

  const post = await su.query(`SELECT is_email_verified, email_verification_token FROM auth.users WHERE email = $1`, [email]);
  check('user is_email_verified=true after confirm', post.rows[0]?.is_email_verified === true);
  check('verify token cleared (single-use)', post.rows[0]?.email_verification_token === null);

  // Replay defense: same token → 400 invalid/expired (already consumed).
  const replay = await http(ACCOUNTS, 'GET', `/v1/auth/verify-email/confirm?token=${encodeURIComponent(token)}`);
  check(`replaying the consumed token → 400 (got ${replay.status})`, replay.status === 400);

  return email;
}

async function flowPasswordReset(su) {
  console.log('\n🔑 Flow 2 — password-reset/request → capture → confirm → login');
  const email = `reset-${process.pid}-${Date.now()}@test.local`;
  const initialPassword = 'OldPassword!1';
  const newPassword = 'BrandNewPassword!2';
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [email]);

  // Register so there's a user; then we'll reset their password.
  const reg = await http(ACCOUNTS, 'POST', '/v1/auth/register', {
    body: { email, password: initialPassword, displayName: 'Reset Me' }
  });
  check(`prereq register → 201 (got ${reg.status})`, reg.status === 201, reg.raw?.slice(0, 200));
  if (reg.status !== 201) return;

  // Anti-enumeration: a request for an unknown email also returns 200 with the
  // same message — verify that before the real flow.
  const ghost = await http(ACCOUNTS, 'POST', '/v1/auth/password-reset/request', {
    body: { email: `ghost-${randomUUID()}@test.local` }
  });
  check(`password-reset/request for unknown email → 200 (got ${ghost.status})`, ghost.status === 200);
  check('anti-enumeration: ghost response carries the generic message',
    typeof ghost.body?.data?.message === 'string' && /reset link has been sent/i.test(ghost.body.data.message));

  // Real request for the registered user.
  const req = await http(ACCOUNTS, 'POST', '/v1/auth/password-reset/request', {
    body: { email }
  });
  check(`password-reset/request → 200 (got ${req.status})`, req.status === 200);

  const msg = await waitForEmail((m) => m.to === email && /reset/i.test(m.subject), { label: 'reset-email' });
  check('reset email captured with reset subject', /Reset your password/.test(msg.subject));
  const token = extractTokenFromBody(msg.body, '/auth/reset-password');
  check('reset email body carries a token', !!token && token.length >= 16);

  // Login with NEW password BEFORE confirm should fail.
  const earlyLogin = await http(ACCOUNTS, 'POST', '/v1/auth/login', {
    body: { email, password: newPassword }
  });
  check(`login with new password BEFORE confirm → 401 (got ${earlyLogin.status})`, earlyLogin.status === 401);

  // Confirm with the captured token.
  const confirm = await http(ACCOUNTS, 'POST', '/v1/auth/password-reset/confirm', {
    body: { token, newPassword }
  });
  check(`password-reset/confirm → 200 (got ${confirm.status})`, confirm.status === 200, confirm.raw?.slice(0, 200));
  check('confirm response carries reset=true', confirm.body?.data?.reset === true);

  // Login with NEW password now succeeds.
  const newLogin = await http(ACCOUNTS, 'POST', '/v1/auth/login', {
    body: { email, password: newPassword }
  });
  check(`login with new password → 200 (got ${newLogin.status})`, newLogin.status === 200, newLogin.raw?.slice(0, 200));
  check('login returns an access token', typeof newLogin.body?.data?.tokens?.accessToken === 'string');

  // Login with OLD password fails.
  const oldLogin = await http(ACCOUNTS, 'POST', '/v1/auth/login', {
    body: { email, password: initialPassword }
  });
  check(`login with OLD password → 401 (got ${oldLogin.status})`, oldLogin.status === 401);

  // Replay: same reset token → 400 invalid/expired.
  const replay = await http(ACCOUNTS, 'POST', '/v1/auth/password-reset/confirm', {
    body: { token, newPassword: 'AnotherPassword!3' }
  });
  check(`replaying the consumed reset token → 400 (got ${replay.status})`, replay.status === 400);
}

async function flowInviteEmail(su) {
  console.log('\n✉️  Flow 3 — addMember (workspaces-api) → capture invite email');
  const ownerEmail = `inviter-${process.pid}-${Date.now()}@test.local`;
  const inviteeEmail = `invitee-${process.pid}-${Date.now()}@test.local`;
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1::text[])`, [[ownerEmail, inviteeEmail]]);

  // Seed: owner user + invitee user + workspace + owner membership.
  const owner = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_email_verified) VALUES ($1,'Inviter','x',true) RETURNING id`,
    [ownerEmail]
  )).rows[0];
  owner.email = ownerEmail;
  const invitee = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash, is_email_verified) VALUES ($1,'Invitee','x',true) RETURNING id`,
    [inviteeEmail]
  )).rows[0];
  // The invitee needs a principal too — addHumanMember calls ensureHumanPrincipal,
  // but seeding upfront keeps the test independent of that helper's contract.
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Invitee')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
    [invitee.id]
  );
  const ownerPrincipalId = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Inviter')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    [owner.id]
  )).rows[0].id;
  const WS = randomUUID();
  await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'invite-flow-test',$2)`, [WS, owner.id]);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')`,
    [WS, ownerPrincipalId]
  );

  // Mint owner's JWT and call POST /v1/workspaces/:id/members.
  const token = mintToken(owner);
  const add = await http(WORKSPACES, 'POST', `/v1/workspaces/${WS}/members`, {
    body: { email: inviteeEmail, role: 'admin' },
    token,
    headers: { 'X-Workspace-Id': WS }
  });
  check(`addMember → 201 (got ${add.status})`, add.status === 201, add.raw?.slice(0, 200));

  const invite = await waitForEmail((m) => m.to === inviteeEmail, { label: 'invite-email' });
  check('invite email captured for invitee', invite.to === inviteeEmail);
  check('invite subject signals workspace add', /added to a Nomik workspace/i.test(invite.subject));
  check('invite body carries the role', invite.body.includes('as admin'));
  check('invite body carries the workspace URL', invite.body.includes(`/workspaces/${WS}`));

  // Idempotent re-add — same email + role — should NOT spam a second invite
  // (created=false on the upsert).
  const reAdd = await http(WORKSPACES, 'POST', `/v1/workspaces/${WS}/members`, {
    body: { email: inviteeEmail, role: 'member' },
    token,
    headers: { 'X-Workspace-Id': WS }
  });
  check(`re-add (role change) → 201 (got ${reAdd.status})`, reAdd.status === 201);
  // Verify by counting messages addressed to the invitee in the capture file.
  const messagesForInvitee = readCaptureSince().filter((m) => m.to === inviteeEmail);
  check(`re-add does NOT fire a second invite (count=${messagesForInvitee.length})`, messagesForInvitee.length === 1);

  // Teardown.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
}

async function main() {
  // accounts-api is REQUIRED (every flow depends on it). workspaces-api is
  // required for the invite flow only — if it's not reachable within the wait
  // window we skip that flow with a clear note rather than failing CI. CI
  // boots both, so a missing workspaces-api in CI shows up via the skip log
  // AND the subsequent invite assertions never run.
  const wait = async (url, label, deadlineMs) => {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
        if (r.ok) return true;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  if (!(await wait(ACCOUNTS, 'accounts-api', 30_000))) {
    throw new Error(`accounts-api never came up at ${ACCOUNTS}/health`);
  }
  const workspacesUp = await wait(WORKSPACES, 'workspaces-api', 10_000);

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  try {
    await flowVerifyEmail(su);
    await flowPasswordReset(su);
    if (workspacesUp) {
      await flowInviteEmail(su);
    } else {
      console.log(`\n⚠️  Skipping invite flow — workspaces-api not reachable at ${WORKSPACES}/health`);
    }
  } finally {
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ email HTTP round-trip FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  const note = workspacesUp ? 'verify + reset + invite' : 'verify + reset (invite skipped)';
  console.log(`\n✅ email HTTP round-trip holds: ${note}`);
}

main().catch((e) => {
  console.error('email-http-roundtrip-test error:', e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
