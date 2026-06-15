#!/usr/bin/env tsx
// Unit tests — HireBlockedHandler + buildLlmConnectorWidget.
//
// Fake NatsConnectionProvider + fake NATS connection. Verifies the handler:
//   - registers a per-workspace bootstrap callback (no eager subscribe)
//   - subscribes to t.<wsId>.hire.*.BLOCKED_FLEET_DORMANT on first open
//   - publishes a card.connect to t.<wsId>.agents.inbox.channel.<channelId>
//     using the event's channelId + role
//   - skips when channelId is absent (no anchor)
//   - skips events that aren't BLOCKED_FLEET_DORMANT
//   - rejects cross-workspace defense (event.workspaceId mismatch)
//   - tolerates malformed JSON
//   - is idempotent (multiple start() calls register one bootstrap)
//
// Plus buildLlmConnectorWidget contract: shape matches packages/widgets
// CardConnectBlock, paths point at the workspaces-api connector endpoint.
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:hire-blocked-handler

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StringCodec } from 'nats';

import { HireBlockedHandler } from '../src/infrastructure/messaging/HireBlockedHandler';
import { buildLlmConnectorWidget } from '../src/infrastructure/messaging/connectorWidget';
import { HireState } from '../src/domain/hire/HireState';
import type { HireEvent } from '../src/domain/hire/HireEvent';
import type { NatsConnectionProvider, WorkspaceBootstrap, WorkspaceNats } from '../src/infrastructure/messaging/NatsConnectionProvider';

const sc = StringCodec();

// ── fakes ─────────────────────────────────────────────────────────────────

interface RecordedPublish { subject: string; data: Uint8Array }

/** Minimal NATS-subject wildcard match: '*' matches one token, '>' matches
 *  one-or-more tokens. The handler subscribes with '*' for the hireId
 *  segment, so emit subjects with concrete hireIds need to match. */
function subjectMatches(pattern: string, subject: string): boolean {
  const p = pattern.split('.');
  const s = subject.split('.');
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '>') return true; // trailing > matches any remaining tokens
    if (i >= s.length) return false;
    if (p[i] !== '*' && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

function makeFakeWs(workspaceId: string): {
  ws: WorkspaceNats;
  published: RecordedPublish[];
  emit(subject: string, data: Uint8Array): void;
  closeAllSubs(): void;
} {
  const published: RecordedPublish[] = [];
  type Push = (msg: { subject: string; data: Uint8Array } | null) => void;
  // Keyed by SUBSCRIPTION pattern (may contain wildcards). emit() walks all
  // patterns and fires every pusher whose pattern matches the emit subject.
  const subs = new Map<string, Push[]>();

  const nc: any = {
    publish(subject: string, data: Uint8Array) {
      // The handler emits TWO things per blocked hire: the connect CARD (→ t.<ws>.agents.inbox.*)
      // AND a WS8 `hire.blocked.<ws>` notification (off-app push/email — the notification engine,
      // HireBlockedHandler.ts §157). These tests assert on the CARD, so record only inbox-card
      // publishes; published[] stays the card ledger the count assertions below expect.
      if (subject.includes('.agents.inbox.')) published.push({ subject, data });
    },
    subscribe(subject: string) {
      const sub = {
        [Symbol.asyncIterator]() {
          const buffer: Array<{ subject: string; data: Uint8Array }> = [];
          const pushers: Push[] = [];
          const list = subs.get(subject) ?? [];
          list.push((msg) => {
            if (msg === null) {
              while (pushers.length) pushers.shift()!(null);
              return;
            }
            const w = pushers.shift();
            if (w) w(msg);
            else buffer.push(msg);
          });
          subs.set(subject, list);
          return {
            async next() {
              if (buffer.length) return { value: buffer.shift()!, done: false };
              return await new Promise((resolve) => {
                pushers.push((msg) => {
                  if (msg === null) resolve({ value: undefined as any, done: true });
                  else resolve({ value: msg, done: false });
                });
              });
            },
          };
        },
        unsubscribe() {
          const list = subs.get(subject);
          if (list) for (const p of list) p(null);
          subs.delete(subject);
        },
      };
      return sub as any;
    },
  };
  return {
    ws: {
      workspaceId,
      accountPublicKey: 'A' + workspaceId,
      userPublicKey: 'U' + workspaceId,
      connection: () => nc,
      jetstream: () => ({} as any),
      manager: () => ({} as any),
      sc,
    },
    published,
    emit(subject, data) {
      for (const [pattern, list] of subs) {
        if (!subjectMatches(pattern, subject)) continue;
        for (const p of list) p({ subject, data });
      }
    },
    closeAllSubs() {
      for (const list of subs.values()) for (const p of list) p(null);
      subs.clear();
    },
  };
}

class FakePool {
  private bootstraps: WorkspaceBootstrap[] = [];
  onFirstOpen(b: WorkspaceBootstrap): void { this.bootstraps.push(b); }
  bootstrapCount(): number { return this.bootstraps.length; }
  /** Simulate the pool calling all bootstraps on first .get() for a workspace. */
  async fireOpen(ws: WorkspaceNats): Promise<void> {
    for (const b of this.bootstraps) await b(ws);
  }
}

// ── HireBlockedHandler ────────────────────────────────────────────────────

function blockedEvent(channelId?: string): HireEvent {
  return {
    schema: 'nomik.hire.event.v1',
    hireId: 'h-test-1',
    workspaceId: 'ws-test',
    state: HireState.BLOCKED_FLEET_DORMANT,
    role: 'CFO',
    requesterUserId: 'agt-oracle',
    requesterDisplayName: 'Nomik',
    approvalId: 'a-test-1',
    channelId,
    agentId: 'agt-cfo-uuid',
    emittedAt: new Date().toISOString(),
  };
}

test('start: registers ONE bootstrap on the pool (idempotent on re-call)', () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  handler.start();
  handler.start();
  assert.equal(pool.bootstrapCount(), 1);
});

test('subscribes to t.<wsId>.hire.*.BLOCKED_FLEET_DORMANT on first open + publishes connect card', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);
  // Yield once more so the IIFE's for-await has actually entered its first
  // iter.next() await BEFORE we emit. Without this the emit can race the
  // subscriber setup (especially under faked iterators).
  await new Promise((r) => setTimeout(r, 5));

  // Emit the blocked event on the right subject.
  const subject = `t.ws-test.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent('grp.test-channel'))));

  // Allow async consumer loop to process.
  await new Promise((r) => setTimeout(r, 30));

  // ONE publish into the channel inbox.
  assert.equal(fake.published.length, 1);
  const p = fake.published[0];
  assert.equal(p.subject, 't.ws-test.agents.inbox.channel.grp.test-channel');

  const payload = JSON.parse(sc.decode(p.data));
  assert.equal(payload.from, 'system.hire');
  assert.equal(payload.to, 'channel.grp.test-channel');
  assert.match(payload.content, /CFO/);
  assert.match(payload.content, /blocked/);
  // Widget shape.
  assert.equal(payload.widget.schema, 'nomik.widget.v1');
  assert.equal(payload.widget.blocks[0].type, 'card.connect');
  assert.equal(payload.widget.blocks[0].connector, 'anthropic');
  assert.match(payload.widget.actions.start_connect.path, /\/v1\/workspaces\/ws-test\/connectors\/anthropic\/connections$/);

  handler.stop();
  fake.closeAllSubs();
});

test('skips events without channelId (no anchor → cannot post)', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);
  const subject = `t.ws-test.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent(undefined))));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.published.length, 0);
  handler.stop();
  fake.closeAllSubs();
});

test('rejects cross-workspace defense (event.workspaceId mismatch)', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-A');
  await pool.fireOpen(fake.ws);

  const event = { ...blockedEvent('grp.test'), workspaceId: 'ws-B' };
  const subject = `t.ws-A.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  fake.emit(subject, sc.encode(JSON.stringify(event)));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.published.length, 0);
  handler.stop();
  fake.closeAllSubs();
});

test('tolerates malformed JSON (logs + continues)', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);
  const subject = `t.ws-test.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  fake.emit(subject, sc.encode('not json'));
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent('grp.test'))));
  await new Promise((r) => setTimeout(r, 20));
  // Only ONE publish (the malformed event was skipped, the good one was acted on).
  assert.equal(fake.published.length, 1);
  handler.stop();
  fake.closeAllSubs();
});

test('preserves channel.<id> prefix when channelId already carries it', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);
  const subject = `t.ws-test.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent('channel.global'))));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.published.length, 1);
  // Should NOT double-prefix to channel.channel.global.
  assert.equal(fake.published[0].subject, 't.ws-test.agents.inbox.channel.global');
  const payload = JSON.parse(sc.decode(fake.published[0].data));
  assert.equal(payload.to, 'channel.global');
  handler.stop();
  fake.closeAllSubs();
});

test('CLEANUP.2 — dedupe: two BLOCKED events for the same hire emit ONE card', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);

  const subject = `t.ws-test.hire.h-test-1.${HireState.BLOCKED_FLEET_DORMANT}`;
  // First BLOCKED — should emit.
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent('grp.test'))));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.published.length, 1);

  // Same hire fires BLOCKED again (retry failed — different provider needed).
  // Handler must NOT emit a second card — the channel already has one.
  fake.emit(subject, sc.encode(JSON.stringify(blockedEvent('grp.test'))));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fake.published.length, 1, 'second BLOCKED for same hire should be deduped');

  handler.stop();
  fake.closeAllSubs();
});

test('CLEANUP.2 — dedupe: different hires emit separate cards', async () => {
  const pool = new FakePool();
  const handler = new HireBlockedHandler(pool as unknown as NatsConnectionProvider);
  handler.start();
  const fake = makeFakeWs('ws-test');
  await pool.fireOpen(fake.ws);

  // Hire A
  fake.emit(`t.ws-test.hire.h-A.${HireState.BLOCKED_FLEET_DORMANT}`,
    sc.encode(JSON.stringify({ ...blockedEvent('grp.test'), hireId: 'h-A', role: 'CFO' })));
  // Hire B
  fake.emit(`t.ws-test.hire.h-B.${HireState.BLOCKED_FLEET_DORMANT}`,
    sc.encode(JSON.stringify({ ...blockedEvent('grp.test'), hireId: 'h-B', role: 'Designer' })));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fake.published.length, 2, 'distinct hires → distinct cards');

  handler.stop();
  fake.closeAllSubs();
});

// ── buildLlmConnectorWidget contract ──────────────────────────────────────

test('buildLlmConnectorWidget: shape for anthropic', () => {
  const w = buildLlmConnectorWidget('anthropic', 'CFO agent waiting', 'ws-1', 'ref-1');
  assert.equal(w.schema, 'nomik.widget.v1');
  assert.equal(w.source.connector, 'anthropic');
  assert.equal(w.source.ref, 'ref-1');
  assert.equal(w.blocks[0].type, 'card.connect');
  assert.equal(w.blocks[0].connector, 'anthropic');
  assert.equal(w.blocks[0].displayName, 'Anthropic Claude');
  assert.equal(w.blocks[0].cta.action_id, 'start_connect');
  assert.equal(w.blocks[0].cta.mode, 'api_key');
  assert.equal(w.actions.start_connect.path, '/v1/workspaces/ws-1/connectors/anthropic/connections');
  assert.equal(w.actions.dismiss.path, '/v1/internal/widget-dismiss');
});

test('buildLlmConnectorWidget: rejects empty reason / workspaceId / unknown kind', () => {
  assert.throws(() => buildLlmConnectorWidget('anthropic', '   ', 'ws-1', 'r'), /reason is required/);
  assert.throws(() => buildLlmConnectorWidget('anthropic', 'x', '', 'r'), /workspaceId is required/);
  // @ts-expect-error — testing runtime guard against an unknown kind.
  assert.throws(() => buildLlmConnectorWidget('made-up' as 'anthropic', 'x', 'ws-1', 'r'), /unknown kind/);
});

test('buildLlmConnectorWidget: openai + google variants', () => {
  const o = buildLlmConnectorWidget('openai', 'r', 'ws-1', 'r1');
  const g = buildLlmConnectorWidget('google', 'r', 'ws-1', 'r1');
  assert.equal(o.blocks[0].displayName, 'OpenAI');
  assert.equal(g.blocks[0].displayName, 'Google Gemini');
});
