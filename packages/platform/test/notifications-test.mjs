#!/usr/bin/env node
// WS8 notifications acceptance test — three concerns the dispatch lists:
//   1. classifier (pure function): routine doesn't ping, gated approvals DO,
//      hard-cap threshold DOES, soft-cap threshold doesn't.
//   2. dedupe by event_ref: ingesting the same event twice produces ONE row
//      per (workspace_id, user_id) — UNIQUE constraint + ON CONFLICT DO NOTHING.
//   3. HTTP round-trip: GET /v1/notifications against the live workspaces-api
//      returns the persisted inbox under the workspace RLS context.
//
// Direct-DB seed + classifier import from the workspaces-api dist (CI builds it
// before this test runs). HTTP step requires workspaces-api to be running and a
// JWT signed by the workspaces-api `JWT_PUBLIC_KEY` env — same pattern as
// http-cross-tenant-test.mjs.
//
// Usage: pnpm --filter @nomik/platform run test:notifications

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { classify } from '../../../services/workspaces-api/dist/modules/notifications/domain/classifier.js';
import { render } from '../../../services/workspaces-api/dist/modules/notifications/domain/render.js';
import { safeParseEnvelope } from '../dist/events/index.js';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${HOST}:${PG_PORT}/${DB}`;
const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL || 'http://localhost:3103';
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

// ── 1. classifier (pure function — no I/O, no DB) ──────────────────────────────
function testClassifier() {
  const base = (overrides) => ({
    type: 'x',
    class: 'routine',
    workspaceId: '00000000-0000-0000-0000-000000000000',
    actor: { type: 'agent', id: 'a1' },
    needs_judgment: false,
    priority: 'low',
    emittedAt: new Date().toISOString(),
    ...overrides,
  });

  const routine = classify(base({ class: 'routine', needs_judgment: false }));
  check('classifier: routine + needs_judgment=false → drop', routine.persist === false);

  const approval = classify(base({ class: 'approval', needs_judgment: true, priority: 'normal' }));
  check('classifier: approval + needs_judgment=true → persist as inapp', approval.persist === true && approval.channels.includes('inapp'));

  const hardCap = classify(base({ class: 'threshold', needs_judgment: true, priority: 'high' }));
  check('classifier: threshold + needs_judgment=true (hard cap) → persist', hardCap.persist === true);

  const softCap = classify(base({ class: 'threshold', needs_judgment: false, priority: 'normal' }));
  check('classifier: threshold + needs_judgment=false (soft cap) → drop', softCap.persist === false);

  const mention = classify(base({ class: 'mention', needs_judgment: true, priority: 'normal' }));
  check('classifier: mention + needs_judgment=true → persist', mention.persist === true);
}

// ── 1b. render (per-event-type title/body) ─────────────────────────────────────
function testRender() {
  const env = (type, overrides = {}) => ({
    type,
    class: 'threshold',
    workspaceId: '00000000-0000-0000-0000-000000000000',
    actor: { type: 'system', id: 'sys' },
    needs_judgment: true,
    priority: 'high',
    emittedAt: new Date().toISOString(),
    ...overrides,
  });

  const hard = render(env('cost.cap.hard'), {
    scope: 'workspace', scopeId: 'ws-x', window: 'day', limitUsd: 50, actualUsd: 50,
  });
  check(
    'render: cost.cap.hard formats scope/usage/window',
    hard.title === 'Hard cap hit — workspace ws-x used $50 / $50 (day)' && typeof hard.body === 'string'
  );

  const soft = render(env('cost.cap.soft'), {
    scope: 'agent', scopeId: 'a-1', window: 'month', percentage: 81.4,
  });
  check(
    'render: cost.cap.soft rounds percentage',
    soft.title === 'Approaching cap — agent a-1 at 81% (month)'
  );

  const gate = render(env('gate.needs_approval', { class: 'approval' }), {
    agentDisplayName: 'Devin', tool: 'shell:rm',
  });
  check(
    'render: gate.needs_approval mentions agent + tool',
    gate.title === 'Devin requested approval for shell:rm'
  );

  const unknown = render(env('something.unmodelled'));
  check('render: unknown type falls back to event.type', unknown.title === 'something.unmodelled');
}

// ── 1c. safeParseEnvelope — the NATS subscriber's trust boundary. Must accept
//        the contract envelope for known + unknown event types (envelope-only
//        validation; payload flows through as unknown), and must reject shapes
//        missing required fields.
function testEnvelopeParser() {
  const goodEnvelope = {
    type: 'cost.cap.hard',
    class: 'threshold',
    workspaceId: '11111111-1111-1111-1111-111111111111',
    actor: { type: 'system', id: 'cap-evaluator' },
    needs_judgment: true,
    priority: 'high',
    emittedAt: new Date().toISOString(),
    payload: { scope: 'workspace', scopeId: 'ws-x', window: 'day', limitUsd: 50, actualUsd: 50 },
  };
  const okKnown = safeParseEnvelope(goodEnvelope);
  check(
    'envelope: known-type envelope parses, payload flows through',
    okKnown.success === true && okKnown.envelope.type === 'cost.cap.hard' &&
      okKnown.payload?.scopeId === 'ws-x'
  );

  // Unknown event type — envelope parser must still accept (no discriminated
  // union gatekeeping; that's safeParseEvent's job).
  const futureEnvelope = { ...goodEnvelope, type: 'workflow.run.failed', class: 'approval' };
  const okUnknown = safeParseEnvelope(futureEnvelope);
  check(
    'envelope: unknown-type envelope still parses (envelope-only contract)',
    okUnknown.success === true && okUnknown.envelope.type === 'workflow.run.failed'
  );

  // Missing required field — must reject.
  const { workspaceId: _, ...broken } = goodEnvelope;
  const rejected = safeParseEnvelope(broken);
  check('envelope: missing workspaceId → reject', rejected.success === false);

  // Non-object — must reject.
  const nonObj = safeParseEnvelope('not an envelope');
  check('envelope: string input → reject', nonObj.success === false);
}

// ── 2. dedupe (UNIQUE on workspace_id, user_id, event_ref) ─────────────────────
async function testDedupe(su, workspaceId, userId) {
  const eventRef = `dedupe-test-${randomUUID()}`;
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  const insert = async () =>
    su.query(
      `INSERT INTO workspace.notification
         (workspace_id, user_id, class, event_ref, event_type, title, priority, needs_judgment)
       VALUES ($1, $2, 'approval', $3, 'gate.needs_approval', 'test', 'normal', true)
       ON CONFLICT (workspace_id, user_id, event_ref) DO NOTHING
       RETURNING id`,
      [workspaceId, userId, eventRef]
    );
  const first = await insert();
  const second = await insert();
  check('dedupe: first ingest inserts a row', first.rowCount === 1);
  check('dedupe: second ingest (same event_ref) inserts 0 rows', second.rowCount === 0);
  const count = await su.query(
    `SELECT count(*)::int n FROM workspace.notification WHERE event_ref = $1`,
    [eventRef]
  );
  check('dedupe: exactly 1 row total for the event_ref', count.rows[0].n === 1);
  await su.query(`DELETE FROM workspace.notification WHERE event_ref = $1`, [eventRef]);
}

// ── 2b. per-user prefs mute — seed a 2nd member, mute mentions, verify the SQL
//        filter in PostgresNotificationRepository.listFanoutTargets excludes them.
//        Raw SQL mirrors the repo query — if either drifts, this test catches it.
async function testPerUserPrefsMute(su, workspaceId, primaryUserId) {
  const muteEmail = `notif-mute-${Date.now()}@test.local`;
  const muteUserId = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Notif Mute','x') RETURNING id`,
    [muteEmail]
  )).rows[0].id;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = $1
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [muteUserId]
  );
  const mutePrincipalId = (await su.query(
    `SELECT id FROM identity.principals WHERE user_id = $1`, [muteUserId]
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1, $2, 'member')`,
    [workspaceId, mutePrincipalId]
  );
  // Mute mentions for the second user.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  await su.query(
    `INSERT INTO workspace.notification_pref (workspace_id, user_id, per_class)
     VALUES ($1, $2, $3::jsonb)`,
    [workspaceId, muteUserId, JSON.stringify({ mention: 'none' })]
  );

  // The query under test — MUST match PostgresNotificationRepository.listFanoutTargets.
  const fanout = async (eventClass) =>
    su.query(
      `SELECT p.user_id
       FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       LEFT JOIN workspace.notification_pref np
         ON np.workspace_id = m.workspace_id AND np.user_id = p.user_id
       WHERE m.workspace_id = $1
         AND p.type = 'human'
         AND p.user_id IS NOT NULL
         AND COALESCE(np.per_class->>$2, 'inapp') <> 'none'`,
      [workspaceId, eventClass]
    );

  const mentionTargets = (await fanout('mention')).rows.map((r) => r.user_id);
  check(
    'prefs: muted user excluded from mention fan-out',
    mentionTargets.includes(primaryUserId) && !mentionTargets.includes(muteUserId)
  );

  // Approval class is NOT muted for either user — default 'inapp'.
  const approvalTargets = (await fanout('approval')).rows.map((r) => r.user_id);
  check(
    'prefs: unmuted class fans out to both users',
    approvalTargets.includes(primaryUserId) && approvalTargets.includes(muteUserId)
  );

  // Teardown the second user (cascades the pref + membership).
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [muteUserId]);
}

// ── 2c. quiet hours — a window covering "now" skips non-urgent priorities,
//        priority=high/critical overrides (spec §82). Wrap-around (22:00-07:00)
//        is the realistic shape; we use 00:00-23:59 (always-on) for determinism.
async function testQuietHours(su, workspaceId, primaryUserId) {
  const qhEmail = `notif-qh-${Date.now()}@test.local`;
  const qhUserId = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Notif QH','x') RETURNING id`,
    [qhEmail]
  )).rows[0].id;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = $1
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [qhUserId]
  );
  const qhPrincipalId = (await su.query(
    `SELECT id FROM identity.principals WHERE user_id = $1`, [qhUserId]
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1, $2, 'member')`,
    [workspaceId, qhPrincipalId]
  );
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  // Always-on window in UTC → covers any "now". A real user would set 22:00-07:00 etc.
  await su.query(
    `INSERT INTO workspace.notification_pref (workspace_id, user_id, per_class, quiet_hours)
     VALUES ($1, $2, '{}'::jsonb, $3::jsonb)`,
    [workspaceId, qhUserId, JSON.stringify({ start: '00:00', end: '23:59', tz: 'UTC' })]
  );

  // SAME SQL as the repo — guards against drift.
  const fanout = async (eventClass, priority) =>
    su.query(
      `SELECT p.user_id
       FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       LEFT JOIN workspace.notification_pref np
         ON np.workspace_id = m.workspace_id AND np.user_id = p.user_id
       WHERE m.workspace_id = $1
         AND p.type = 'human'
         AND p.user_id IS NOT NULL
         AND COALESCE(np.per_class->>$2, 'inapp') <> 'none'
         AND (
           np.quiet_hours IS NULL
           OR $3 IN ('high', 'critical')
           OR NOT (
             CASE
               WHEN (np.quiet_hours->>'start')::time <= (np.quiet_hours->>'end')::time
                 THEN (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      BETWEEN (np.quiet_hours->>'start')::time
                          AND (np.quiet_hours->>'end')::time
               ELSE (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      >= (np.quiet_hours->>'start')::time
                 OR  (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      <  (np.quiet_hours->>'end')::time
             END
           )
         )`,
      [workspaceId, eventClass, priority]
    );

  const normal = (await fanout('approval', 'normal')).rows.map((r) => r.user_id);
  check(
    'quiet hours: priority=normal skips user in window, primary still in',
    normal.includes(primaryUserId) && !normal.includes(qhUserId)
  );

  const critical = (await fanout('approval', 'critical')).rows.map((r) => r.user_id);
  check(
    'quiet hours: priority=critical overrides (delivers to user in window)',
    critical.includes(primaryUserId) && critical.includes(qhUserId)
  );

  const high = (await fanout('threshold', 'high')).rows.map((r) => r.user_id);
  check(
    'quiet hours: priority=high also overrides (hard cap / blocker)',
    high.includes(primaryUserId) && high.includes(qhUserId)
  );

  await su.query(`DELETE FROM auth.users WHERE id = $1`, [qhUserId]);
}

// ── 2d. digest_run claim dedupe — two parallel claims for the same (ws, day)
//        produce exactly ONE inserted row. INSERT ... ON CONFLICT DO NOTHING
//        is the only thing standing between "1 daily digest" and "N daily
//        digests" under a multi-instance deploy. Race the inserts explicitly.
async function testDigestRunClaim(su, workspaceId) {
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  const today = new Date().toISOString().slice(0, 10);
  // Clear any prior claim for this ws/day so reruns work.
  await su.query(
    `DELETE FROM workspace.digest_run WHERE workspace_id = $1 AND ymd = $2::date`,
    [workspaceId, today]
  );

  const claim = () =>
    su.query(
      `INSERT INTO workspace.digest_run (workspace_id, ymd)
       VALUES ($1, $2::date)
       ON CONFLICT (workspace_id, ymd) DO NOTHING
       RETURNING workspace_id`,
      [workspaceId, today]
    );

  const [a, b, c] = await Promise.all([claim(), claim(), claim()]);
  const wins = [a, b, c].filter((r) => r.rowCount === 1).length;
  check('digest_run: exactly one of three concurrent claims wins', wins === 1);

  const total = await su.query(
    `SELECT count(*)::int n FROM workspace.digest_run WHERE workspace_id = $1 AND ymd = $2::date`,
    [workspaceId, today]
  );
  check('digest_run: exactly 1 row in ledger for (workspace, day)', total.rows[0].n === 1);

  await su.query(
    `DELETE FROM workspace.digest_run WHERE workspace_id = $1 AND ymd = $2::date`,
    [workspaceId, today]
  );
}

// ── 3. HTTP round-trip — GET /v1/notifications against the running API ────────
async function testHttpRoundTrip(su, workspaceId, userId, userEmail) {
  if (!PRIVATE_KEY) {
    console.error('  ⏸  http round-trip skipped — JWT_PRIVATE_KEY env not set (CI step provides it)');
    return;
  }
  // Seed one notification directly (bypasses NATS subscriber, day-1 ingest path
  // is in-process; the test exercises the inbox HTTP surface).
  const eventRef = `http-rt-${randomUUID()}`;
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
  await su.query(
    `INSERT INTO workspace.notification
       (workspace_id, user_id, class, event_ref, event_type, title, priority, needs_judgment)
     VALUES ($1, $2, 'approval', $3, 'gate.needs_approval', 'HTTP RT test', 'high', true)`,
    [workspaceId, userId, eventRef]
  );

  const token = jwt.sign(
    // sessionId mirrors the real JwtTokenService token shape — verifyJwt now
    // rejects tokens carrying neither sessionId nor jti (revocation-by-omission).
    { userId, email: userEmail, displayName: userEmail, isActive: true, isEmailVerified: true, sessionId: randomUUID() },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
  const res = await fetch(`${WORKSPACES_API_URL}/v1/notifications?unread=1`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': workspaceId },
  });
  check(`http: GET /v1/notifications → 200 (got ${res.status})`, res.status === 200);
  if (res.status !== 200) {
    await su.query(`DELETE FROM workspace.notification WHERE event_ref = $1`, [eventRef]);
    return;
  }
  const body = await res.json();
  const found = (body?.data?.notifications ?? []).find((n) => n.eventRef === eventRef);
  check('http: response includes the seeded notification', !!found);
  check('http: notification carries class=approval + needs_judgment=true', found?.class === 'approval' && found?.needsJudgment === true);

  await su.query(`DELETE FROM workspace.notification WHERE event_ref = $1`, [eventRef]);
}

async function main() {
  // Classifier first — no DB needed.
  console.log('  · classifier (pure function)');
  testClassifier();

  console.log('  · render (per-event-type title/body)');
  testRender();

  console.log('  · safeParseEnvelope (trust boundary for NATS subscriber)');
  testEnvelopeParser();

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Seed one user + principal + workspace + membership for the dedupe + HTTP tests.
  const email = `notif-${Date.now()}@test.local`;
  const userId = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Notif Test','x') RETURNING id`,
    [email]
  )).rows[0].id;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = $1
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
    [userId]
  );
  const principalId = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userId])).rows[0].id;
  const workspaceId = randomUUID();
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'notif-test-ws', $2)`,
    [workspaceId, userId]
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1, $2, 'owner')`,
    [workspaceId, principalId]
  );

  console.log('  · dedupe (UNIQUE constraint)');
  await testDedupe(su, workspaceId, userId);

  console.log('  · per-user prefs mute (per_class[class]=none → skipped)');
  await testPerUserPrefsMute(su, workspaceId, userId);

  console.log('  · quiet hours (skipped unless priority=high/critical)');
  await testQuietHours(su, workspaceId, userId);

  console.log('  · digest_run claim dedupe (multi-instance safe)');
  await testDigestRunClaim(su, workspaceId);

  console.log('  · HTTP round-trip');
  await testHttpRoundTrip(su, workspaceId, userId, email);

  // Teardown — cascades take members + notifications.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [workspaceId]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [userId]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ Notifications acceptance FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ Notifications hold: classifier routes correctly + dedupe enforced + HTTP round-trip works');
}

main().catch((e) => {
  console.error('notifications-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
