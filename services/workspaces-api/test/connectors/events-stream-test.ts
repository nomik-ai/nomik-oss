#!/usr/bin/env tsx
// WS-CONNECTORS Phase E follow-up A — events-stream durability CI gate.
//
// Validates the JetStream stream that captures inbound-webhook publishes:
//   ✓ ensureEventsStream creates CONNECTOR_EVENTS on first call
//   ✓ second call is idempotent (no error; config preserved)
//   ✓ a core nc.publish to t.<ws>.events.<class>.<kind> lands in the stream
//   ✓ subjects pattern matches every event-class + kind combination
//   ✓ pull consumer reads the persisted message back
//
// Preflight-gated: skip cleanly if NATS isn't reachable (mirrors the
// workflows-runner-test pattern).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:events-stream

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  AckPolicy,
  connect,
  credsAuthenticator,
  StringCodec,
  type NatsConnection,
  type ConnectionOptions,
} from 'nats';
import { generateUser } from '@nomik/platform';
import {
  EVENTS_STREAM,
  EVENTS_SUBJECT_PATTERN,
  ensureEventsStream,
} from '../../src/modules/connectors/webhooks/events-stream';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
// CI's nats-bootstrap step exports a per-workspace account seed so this test
// can connect inside an account boundary — same pattern as test:nats-isolation.
// Locally (operator-authed broker, no seed env) we skip cleanly with a clear
// reason; reusing the bootstrap output keeps tests honest about the per-account
// production shape rather than dropping back to a single-account dev broker.
const ACCOUNT_SEED = process.env.NATS_CI_WS_A_SEED;
const sc = StringCodec();

const state: { ready: boolean; reason?: string; nc?: NatsConnection } = { ready: false };

async function tryConnect(): Promise<NatsConnection> {
  const opts: ConnectionOptions = { servers: NATS_URL, name: 'events-stream-test', reconnect: false, timeout: 2_000 };
  if (ACCOUNT_SEED) {
    const user = await generateUser(ACCOUNT_SEED, 'events-stream-test');
    opts.authenticator = credsAuthenticator(new TextEncoder().encode(user.creds));
  }
  return connect(opts);
}

before(async () => {
  try {
    state.nc = await tryConnect();
    // Probe JetStream availability — bail with a clear reason if -js isn't on.
    await state.nc.jetstreamManager();
    state.ready = true;
  } catch (err: any) {
    const hint = ACCOUNT_SEED ? '' : ' (set NATS_CI_WS_A_SEED to run against an account-authed broker)';
    state.reason = `NATS unreachable or JetStream off: ${err?.message || String(err)}${hint}`;
  }
});

after(async () => {
  if (state.nc) {
    // Drop the stream so reruns start clean. Tolerate failures.
    try {
      const jsm = await state.nc.jetstreamManager();
      await jsm.streams.delete(EVENTS_STREAM).catch(() => undefined);
    } catch { /* */ }
    try { await state.nc.drain(); } catch { /* */ }
  }
});

test('ensureEventsStream creates CONNECTOR_EVENTS with the documented subject pattern', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  // Best-effort pre-clean in case a prior run left it around.
  const jsm = await state.nc!.jetstreamManager();
  await jsm.streams.delete(EVENTS_STREAM).catch(() => undefined);

  const ok = await ensureEventsStream(state.nc!);
  assert.equal(ok, true, 'helper reports success');

  const info = await jsm.streams.info(EVENTS_STREAM);
  assert.equal(info.config.name, EVENTS_STREAM);
  assert.deepEqual(info.config.subjects, [EVENTS_SUBJECT_PATTERN]);
});

test('ensureEventsStream is idempotent on a second call', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const ok = await ensureEventsStream(state.nc!);
  assert.equal(ok, true);
  // Still one stream + still the same name.
  const jsm = await state.nc!.jetstreamManager();
  const info = await jsm.streams.info(EVENTS_STREAM);
  assert.equal(info.config.name, EVENTS_STREAM);
});

test('core nc.publish to t.<ws>.events.<class>.<kind> persists in the stream + replays via pull consumer', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  const ws = `9b9b9b9b-9b9b-4b9b-8b9b-${Date.now().toString().padStart(12, '0').slice(-12)}`;
  const subject = `t.${ws}.events.threshold.stripe`;
  const payload = JSON.stringify({ provider_event_id: 'evt_test_1', kind: 'stripe', body: { ok: true } });

  state.nc!.publish(subject, sc.encode(payload));
  await state.nc!.flush();

  const jsm = await state.nc!.jetstreamManager();
  // Ephemeral durable consumer scoped to the just-published subject.
  const durable = `events-test-${Date.now()}`;
  await jsm.consumers.add(EVENTS_STREAM, {
    durable_name: durable,
    filter_subject: subject,
    ack_policy: AckPolicy.Explicit,
  });

  try {
    const js = state.nc!.jetstream();
    const c = await js.consumers.get(EVENTS_STREAM, durable);
    const msg = await c.next({ expires: 2_000 });
    assert.ok(msg, 'pull consumer received a message within 2s');
    assert.equal(msg!.subject, subject);
    assert.equal(sc.decode(msg!.data), payload);
    msg!.ack();
  } finally {
    await jsm.consumers.delete(EVENTS_STREAM, durable).catch(() => undefined);
  }
});

test('subject pattern catches every (class, kind) combination', async (t) => {
  if (!state.ready) return t.skip(state.reason);
  // Spot-check the four classes × two real kinds — if the pattern is
  // wrong (e.g. literal wsId baked in), the stream's `subjects` would
  // be too narrow + this would fail by virtue of no message lands.
  const ws = `aaaaaaaa-aaaa-4aaa-8aaa-${Date.now().toString().padStart(12, '0').slice(-12)}`;
  const combos = [
    `t.${ws}.events.approval.github`,
    `t.${ws}.events.mention.slack`,
    `t.${ws}.events.threshold.gocardless`,
    `t.${ws}.events.routine.plaid`,
  ];
  const jsm = await state.nc!.jetstreamManager();
  const before = (await jsm.streams.info(EVENTS_STREAM)).state.messages;
  for (const s of combos) state.nc!.publish(s, sc.encode('{}'));
  await state.nc!.flush();
  // Small read-after-write wait — jsm.streams.info lags publish briefly.
  await new Promise((r) => setTimeout(r, 50));
  const after = (await jsm.streams.info(EVENTS_STREAM)).state.messages;
  assert.equal(after - before, combos.length, `expected ${combos.length} new messages; got ${after - before}`);
});
