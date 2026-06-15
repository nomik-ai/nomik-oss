#!/usr/bin/env node
// Acceptance gate for the templates layer + sendTemplated + the suppression /
// idempotency / Svix hooks. No DB, no network — pure in-memory + injectable
// hooks so this test runs as a fast unit gate alongside email-flow-test.mjs
// (which already covers the env-driven provider selection and PG round-trips).
//
// Sections:
//   1. Every TemplateName renders with a non-empty subject + html + text and
//      embeds the URL we passed in.
//   2. sendTemplated → CaptureProvider captures html AND text.
//   3. Suppression check causes sendEmail to throw EmailSuppressedError;
//      lifting the hook restores normal behavior.
//   4. IdempotencyStore: first send proceeds, replay is a silent no-op;
//      caller doesn't need to handle a "duplicate" distinction.
//   5. verifySvixSignature accepts a correctly-signed payload, rejects a
//      tampered body, rejects an out-of-tolerance timestamp.
//
// Usage: pnpm --filter @nomik/platform run test:email-templates

import { createHmac } from 'node:crypto';
import {
  renderTemplate,
  sendTemplated,
  sendEmail,
  setEmailProvider,
  setSuppressionCheck,
  setIdempotencyStore,
  CaptureProvider,
  EmailSuppressedError,
  verifySvixSignature,
  SvixVerificationError
} from '../dist/index.js';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

// ──────────────────────────────────────────────────────────────────────────
// Section 1 — every template renders
// ──────────────────────────────────────────────────────────────────────────

function testTemplateRendering() {
  console.log('\n🎨 Section 1 — every template renders');

  const verifyUrl = 'https://app.nomik.ai/auth/verify-email?token=ABC123';
  const verify = renderTemplate('verify-email', {
    displayName: 'Ada',
    verifyUrl,
    ttlHours: 24
  });
  check('verify-email subject non-empty', verify.subject.length > 0);
  check('verify-email html non-empty', verify.html.length > 0);
  check('verify-email text non-empty', verify.text.length > 0);
  check('verify-email html embeds the URL', verify.html.includes(verifyUrl));
  check('verify-email text embeds the URL', verify.text.includes(verifyUrl));
  check('verify-email greets the user by name', verify.html.includes('Ada') && verify.text.includes('Ada'));

  const resetUrl = 'https://app.nomik.ai/auth/reset-password?token=DEF456';
  const reset = renderTemplate('password-reset', {
    displayName: '',
    resetUrl,
    ttlMinutes: 60
  });
  check('password-reset html embeds the URL', reset.html.includes(resetUrl));
  check('password-reset greets generically when no display name', reset.text.startsWith('Reset your password'));

  const wsUrl = 'https://app.nomik.ai/workspaces/abc-123';
  const inviteExisting = renderTemplate('workspace-invite-existing', {
    workspaceName: 'Atelier',
    role: 'admin',
    workspaceUrl: wsUrl
  });
  check('invite-existing html embeds the URL', inviteExisting.html.includes(wsUrl));
  check('invite-existing references workspace name when present', inviteExisting.html.includes('Atelier'));
  check('invite-existing references role', inviteExisting.html.includes('admin'));

  const acceptUrl = 'https://app.nomik.ai/invites/tok_GHI789';
  const inviteToken = renderTemplate('workspace-invite-token', {
    role: 'member',
    acceptUrl,
    ttlDays: 7
  });
  check('invite-token html embeds the accept URL', inviteToken.html.includes(acceptUrl));
  check('invite-token falls back to generic phrasing without workspace name', inviteToken.html.includes('a Nomik workspace'));
  check('invite-token signals ttl in days', inviteToken.html.includes('7'));

  const orgAcceptUrl = 'https://app.nomik.ai/organizations?invite=tok_ORG456';
  const orgInviteToken = renderTemplate('org-invite-token', {
    orgName: 'Acme HQ',
    role: 'admin',
    acceptUrl: orgAcceptUrl,
    ttlDays: 7
  });
  check('org-invite-token html embeds the accept URL', orgInviteToken.html.includes(orgAcceptUrl));
  check('org-invite-token references the org name when present', orgInviteToken.html.includes('Acme HQ'));
  check('org-invite-token references the role', orgInviteToken.html.includes('admin'));
  check('org-invite-token falls back to generic phrasing without org name',
    renderTemplate('org-invite-token', { role: 'member', acceptUrl: orgAcceptUrl, ttlDays: 7 }).html.includes('a Nomik organization'));
  check('org-invite-token signals ttl in days', orgInviteToken.html.includes('7'));

  const owner = renderTemplate('owner-promotion', {
    workspaceName: 'Atelier',
    workspaceUrl: wsUrl
  });
  check('owner-promotion html embeds the URL', owner.html.includes(wsUrl));
  check('owner-promotion mentions ownership', /owner/i.test(owner.subject));

  // All templates produce email-safe HTML (doctype + body tag).
  for (const [name, r] of [
    ['verify-email', verify],
    ['password-reset', reset],
    ['workspace-invite-existing', inviteExisting],
    ['workspace-invite-token', inviteToken],
    ['org-invite-token', orgInviteToken],
    ['owner-promotion', owner]
  ]) {
    check(`${name} html is a full document`, r.html.includes('<!doctype html>') && r.html.includes('</body>'));
    check(`${name} html has no unsubstituted template markers`, !/{{\s*\w+\s*}}/.test(r.html) && !/\$\{\w+\}/.test(r.html));
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Section 2 — sendTemplated captures html + text
// ──────────────────────────────────────────────────────────────────────────

async function testSendTemplated() {
  console.log('\n📮 Section 2 — sendTemplated captures html + text');
  const cap = new CaptureProvider();
  setEmailProvider(cap);
  process.env.EMAIL_FROM = 'tests@example.local';

  await sendTemplated({
    to: 'alice@example.com',
    template: 'verify-email',
    props: { displayName: 'Alice', verifyUrl: 'https://x/v?t=abc', ttlHours: 24 }
  });
  const out = cap.drain();
  check('one message captured', out.length === 1);
  check('captured message has html body', !!out[0]?.html && out[0].html.includes('Alice'));
  check('captured message has text body (plain-text fallback present)', out[0]?.body?.includes('Alice'));
  check('subject mirrors the template', out[0]?.subject === 'Verify your email — Nomik');
  check('from honors EMAIL_FROM', out[0]?.from === 'tests@example.local');

  setEmailProvider(null);
}

// ──────────────────────────────────────────────────────────────────────────
// Section 3 — suppression check
// ──────────────────────────────────────────────────────────────────────────

async function testSuppression() {
  console.log('\n🚫 Section 3 — suppression check');
  const cap = new CaptureProvider();
  setEmailProvider(cap);

  // Inject a hook that suppresses one specific address.
  setSuppressionCheck({
    isSuppressed: async (email) => email === 'bounced@example.com'
  });

  let threw = null;
  try {
    await sendEmail({ to: 'bounced@example.com', subject: 's', body: 'b' });
  } catch (err) {
    threw = err;
  }
  check('sendEmail throws EmailSuppressedError for suppressed address', threw instanceof EmailSuppressedError);
  check('no message was dispatched to suppressed address', cap.outbox.length === 0);

  // Non-suppressed address still goes through.
  await sendEmail({ to: 'ok@example.com', subject: 's', body: 'b' });
  check('non-suppressed address dispatches normally', cap.drain().length === 1);

  // Hook removal restores normal behavior.
  setSuppressionCheck(null);
  await sendEmail({ to: 'bounced@example.com', subject: 's', body: 'b' });
  check('lifting the hook lets the previously-suppressed address through', cap.drain().length === 1);

  setEmailProvider(null);
}

// ──────────────────────────────────────────────────────────────────────────
// Section 4 — idempotency hook
// ──────────────────────────────────────────────────────────────────────────

async function testIdempotency() {
  console.log('\n🪪 Section 4 — idempotency hook');
  const cap = new CaptureProvider();
  setEmailProvider(cap);

  // Fake store that reserves keys in a Set; reserve returns false on replay.
  const reserved = new Set();
  setIdempotencyStore({
    reserve: async (key) => {
      if (reserved.has(key)) return false;
      reserved.add(key);
      return true;
    }
  });

  await sendEmail({ to: 'a@example.com', subject: 's', body: 'b', idempotencyKey: 'verify:user-1:tok-12345' });
  await sendEmail({ to: 'a@example.com', subject: 's', body: 'b', idempotencyKey: 'verify:user-1:tok-12345' });
  await sendEmail({ to: 'a@example.com', subject: 's', body: 'b', idempotencyKey: 'verify:user-1:tok-99999' });
  await sendEmail({ to: 'a@example.com', subject: 's', body: 'b' }); // no key → no dedup

  const out = cap.drain();
  check('first send + new-key send + no-key send all proceed', out.length === 3);
  check('replay of same key was a silent no-op', !out.some((m, i, arr) => i > 0 && arr.filter((x) => x === m).length > 1));

  // Hook that throws — sendEmail should fail-OPEN (proceed with the send).
  setIdempotencyStore({
    reserve: async () => { throw new Error('redis down'); }
  });
  let threw = false;
  try {
    await sendEmail({ to: 'b@example.com', subject: 's', body: 'b', idempotencyKey: 'verify:user-2:tok-1' });
  } catch {
    threw = true;
  }
  check('idempotency store outage fails OPEN (send still proceeds, no throw)', !threw);
  check('the send went through despite the hook error', cap.drain().length === 1);

  setIdempotencyStore(null);
  setEmailProvider(null);
}

// ──────────────────────────────────────────────────────────────────────────
// Section 5 — Svix signature verification
// ──────────────────────────────────────────────────────────────────────────

function testSvix() {
  console.log('\n🔏 Section 5 — Svix signature verification');

  const secret = 'whsec_' + Buffer.from('test-secret-bytes-32-character').toString('base64');
  const secretRaw = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const id = 'msg_2RtTfQ5Z';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: 'email.bounced', data: { to: ['x@y.z'], bounce: { type: 'Permanent' } } });
  const sigBuf = createHmac('sha256', secretRaw).update(`${id}.${timestamp}.${body}`).digest();
  const signature = `v1,${sigBuf.toString('base64')}`;

  let threw = false;
  try {
    verifySvixSignature({ id, timestamp, signature, rawBody: body, secret });
  } catch (e) {
    threw = true;
    console.error('  unexpected throw on valid sig:', e);
  }
  check('valid signature passes', !threw);

  // Tampered body must reject.
  let tamperedThrew = false;
  try {
    verifySvixSignature({
      id, timestamp, signature,
      rawBody: body + 'tampered',
      secret
    });
  } catch (e) {
    tamperedThrew = e instanceof SvixVerificationError;
  }
  check('tampered body throws SvixVerificationError', tamperedThrew);

  // Out-of-tolerance timestamp must reject.
  let tsThrew = false;
  try {
    verifySvixSignature({
      id,
      timestamp: String(Math.floor(Date.now() / 1000) - 10 * 60), // 10m ago, default tolerance 5m
      signature,
      rawBody: body,
      secret
    });
  } catch (e) {
    tsThrew = e instanceof SvixVerificationError;
  }
  check('out-of-tolerance timestamp throws SvixVerificationError', tsThrew);

  // Missing headers reject.
  let missingThrew = false;
  try {
    verifySvixSignature({ id: '', timestamp, signature, rawBody: body, secret });
  } catch (e) {
    missingThrew = e instanceof SvixVerificationError;
  }
  check('missing svix-id throws SvixVerificationError', missingThrew);

  // Multi-tuple header (key rotation scenario) — any matching v1 accepts.
  const noise = `v1,${Buffer.from('not-a-real-sig').toString('base64')}`;
  let multiThrew = false;
  try {
    verifySvixSignature({
      id, timestamp,
      signature: `${noise} ${signature}`,
      rawBody: body,
      secret
    });
  } catch {
    multiThrew = true;
  }
  check('multi-tuple header accepts when one signature matches', !multiThrew);
}

async function main() {
  testTemplateRendering();
  await testSendTemplated();
  await testSuppression();
  await testIdempotency();
  testSvix();

  if (failures > 0) {
    console.error(`\n❌ email-templates FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ email-templates holds: rendering + sendTemplated + hooks + Svix all green');
}

main().catch((e) => {
  console.error('email-templates-test error:', e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
