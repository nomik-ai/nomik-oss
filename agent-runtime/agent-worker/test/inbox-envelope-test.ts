#!/usr/bin/env tsx
// Layer A — D-RFS-2 shared inbox-envelope contract (test:inbox-envelope). The reply-as-text path
// (worker) and the send_message MCP tool (mcp-agent-server) BOTH route through this one builder so
// DM/thread/wake/mention semantics never diverge. These tests pin the exact wire shape — anything
// they don't cover is "free to change"; anything they DO cover is load-bearing for the gateway's
// channel-relay (subject filter `t.*.agents.inbox.channel.>`), the bridge consumers, and the
// MENTIONS-PROTOCOL resolver. Reference: docs/specs/AGENT-RUNTIME/INTERACTION-PROTOCOL.md §4.2.
//
// REGRESSION coverage:
//   - 2026-05-28 channel-prefix omission: worker published `t.<ws>.agents.inbox.grp.X` but the
//     relay filter is `t.*.agents.inbox.channel.>` → message bypassed the relay → vanished on
//     hard refresh. The worker callers must prefix `channel.` for channel targets. We assert the
//     envelope-builder's behavior is correct and document the caller's responsibility.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInboxEnvelope, publishInbox } from '../../shared/inboxEnvelope';

test('buildInboxEnvelope: bare DM (sender + recipient sorted pair as threadId)', () => {
  const env = buildInboxEnvelope('agent.alice', 'agent.bob', 'hello');
  assert.equal(env.from, 'agent.alice');
  assert.equal(env.to, 'agent.bob');
  assert.equal(env.threadId, 'agent.alice.agent.bob'); // sorted alphabetically
  assert.equal(env.content, 'hello');
  assert.ok(env.id && env.id.length > 8, 'envelope must mint a uuid');
  assert.ok(env.timestamp.endsWith('Z'), 'ISO-8601 UTC timestamp');
  // optional fields omitted by default — keeps the wire small + matches historical shape
  assert.equal('runId' in env, false);
  assert.equal('traceId' in env, false);
  assert.equal('thread' in env, false);
  assert.equal('broadcast' in env, false);
  assert.equal('mentions' in env, false);
  assert.equal('wakeAuthorized' in env, false);
  assert.equal('widget' in env, false);
});

test('buildInboxEnvelope: sort is deterministic regardless of caller order', () => {
  const a = buildInboxEnvelope('agent.zeta', 'agent.alpha', 'msg');
  const b = buildInboxEnvelope('agent.alpha', 'agent.zeta', 'msg');
  assert.equal(a.threadId, b.threadId, 'sorted-pair tid must be invariant under sender/recipient swap');
  assert.equal(a.threadId, 'agent.alpha.agent.zeta');
});

test('buildInboxEnvelope: threaded reply uses <to>.t.<root> tid, not the sorted pair', () => {
  // D-ACT-TRACE-PERTHREAD — the channel-relay matches by this exact pattern. Drift here =
  // orphan trace or wrong-trace under the reply (silent UX bug).
  const env = buildInboxEnvelope('agent.alice', 'channel.grp-x', 'in-thread reply', { thread: 'root-msg-99' });
  assert.equal(env.threadId, 'channel.grp-x.t.root-msg-99');
  assert.equal(env.thread, 'root-msg-99');
});

test('buildInboxEnvelope: all optional fields ride through verbatim', () => {
  const env = buildInboxEnvelope('agent.alice', 'channel.grp-x', 'rich reply', {
    thread: 'root-99',
    broadcast: true,
    wakeAuthorized: true,
    mentions: ['Alice', 'Bob'],
    runId: 'run-abc',
    traceId: 'trace-xyz',
    widget: { schema: 'nomik.widget.v1', blocks: [] },
  });
  assert.equal(env.broadcast, true);
  assert.equal(env.wakeAuthorized, true);
  assert.deepEqual(env.mentions, ['Alice', 'Bob']);
  assert.equal(env.runId, 'run-abc');
  assert.equal(env.traceId, 'trace-xyz');
  assert.deepEqual(env.widget, { schema: 'nomik.widget.v1', blocks: [] });
});

test('buildInboxEnvelope: empty mentions array is OMITTED (don\'t broadcast empty arrays on the wire)', () => {
  const env = buildInboxEnvelope('a', 'b', 'm', { mentions: [] });
  assert.equal('mentions' in env, false);
});

test('publishInbox: channel send → ONLY inbox subject (no conv-subject for channel routing)', async () => {
  // The gateway's bridge channel-relay subscribes to `t.*.agents.inbox.channel.>` and routes to
  // handleAgentChannelReply → js.publish(channelSubject) on AGENT_CHANNELS. The DM conv-subject
  // (`t.<ws>.agents.dm.<from>.<to>`) is for true DMs only; writing one for a channel send lands a
  // nonsensical DM-shaped record in AGENT_DMS that no consumer reads (and dirties the channels-list
  // resolver's DM-subject scan — ChannelService.listChannels ~:280). Skipped 2026-05-28 post-D-RFS-2
  // incident as part of B7/B8 cleanup. The shared util doesn't ADD the `channel.` prefix (callers
  // own that routing decision); a `to='channel.grp-x'` produces the relay-visible inbox subject.
  const published: Array<{ subject: string; bytes: number }> = [];
  const ctx = {
    js: { publish: async (subject: string, payload: Uint8Array) => { published.push({ subject, bytes: payload.length }); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await publishInbox(ctx, 'channel.grp-x', 'hello channel', { runId: 'r1' });
  assert.equal(published.length, 1, 'channel sends produce ONE publish (inbox subject only) — no DM conv-subject');
  assert.equal(published[0].subject, 't.ws-test-001.agents.inbox.channel.grp-x',
    'inbox subject MUST include the channel. prefix so the bridge relay (filter t.*.agents.inbox.channel.>) picks it up');
  assert.ok(published[0].bytes > 0);
});

test('publishInbox: true DM (no channel. prefix) → fans out to BOTH inbox + conv subject', async () => {
  // Bare agent↔agent DM: the conv-subject is the legitimate DM transcript copy that ChannelService
  // scans to discover agent↔agent DMs (listChannels ~:280). Channel sends skip it (above); true DMs
  // keep it. This separates the two routing concerns cleanly.
  const published: Array<{ subject: string; bytes: number }> = [];
  const ctx = {
    js: { publish: async (subject: string, payload: Uint8Array) => { published.push({ subject, bytes: payload.length }); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await publishInbox(ctx, 'agent.bob', 'hi bob', { runId: 'r2' });
  assert.equal(published.length, 2, 'a true DM produces TWO publishes (conv + inbox)');
  assert.equal(published[0].subject, 't.ws-test-001.agents.dm.agent.alice.agent.bob');
  assert.equal(published[1].subject, 't.ws-test-001.agents.inbox.agent.bob');
});

test('publishInbox: bare (no channel. prefix) → BYPASSES the relay filter (regression-doc)', async () => {
  // This test pins the failure mode of the 2026-05-28 bug for clarity: when the caller forgets
  // the `channel.` prefix, the published subject is `agents.inbox.grp-x` (no `channel.` segment),
  // which does NOT match the relay's filter `t.*.agents.inbox.channel.>`. The publish "succeeds"
  // but no consumer persists it. This test documents that contract so a future regression has a
  // canary that fails loudly.
  const published: string[] = [];
  const ctx = {
    js: { publish: async (subject: string) => { published.push(subject); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await publishInbox(ctx, 'grp-x', 'oops — missing channel. prefix', {});
  const inboxSubject = published.find((s) => s.includes('.agents.inbox.'));
  assert.equal(inboxSubject, 't.ws-test-001.agents.inbox.grp-x',
    'documents the regression — subject lacks `channel.` segment, bridge relay\'s `channel.>` filter skips it');
  // The relay filter assertion (manual): `t.*.agents.inbox.channel.>` does NOT match `t.<ws>.agents.inbox.grp-x`.
  // Subject must start with `t.<wsId>.agents.inbox.channel.` for the relay to pick it up.
  assert.ok(!inboxSubject!.match(/\.agents\.inbox\.channel\./),
    'this is the failing-mode pattern — make sure callers normalize before publish');
});

test('publishInbox: thread reply → only inbox subject (skip conversation log per AGENT-THREADING-DESIGN §5.3)', async () => {
  // A threaded reply is NOT part of the main 1:1/channel transcript — skip the conversation-log
  // copy so it surfaces only in the thread (the bridge stores it on the .t.<root> sub-subject).
  const published: string[] = [];
  const ctx = {
    js: { publish: async (subject: string) => { published.push(subject); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await publishInbox(ctx, 'channel.grp-x', 'in-thread reply', { thread: 'root-99' });
  assert.equal(published.length, 1, 'thread reply skips the conversation-log copy');
  assert.equal(published[0], 't.ws-test-001.agents.inbox.channel.grp-x');
});

// ── APPROVAL-FLOW-REDESIGN v0.2 Phase γ — typed approval_resolved / approval_expired envelopes ──

test('buildInboxEnvelope: approval_resolved (deny) — typed fields ride verbatim', () => {
  const env = buildInboxEnvelope('system.approval', 'agt-oracle', 'Denied by @op', {
    type: 'approval_resolved',
    approvalId: 'a-deny-1',
    decision: 'deny',
    resolvedBy: 'human:usr-op-1',
    approvalReason: 'Security: external recipient not whitelisted',
  });
  assert.equal(env.type, 'approval_resolved');
  assert.equal(env.approvalId, 'a-deny-1');
  assert.equal(env.decision, 'deny');
  assert.equal(env.resolvedBy, 'human:usr-op-1');
  assert.equal(env.approvalReason, 'Security: external recipient not whitelisted');
  // Result + failureDetail omitted on deny.
  assert.equal('result' in env, false);
  assert.equal('failureDetail' in env, false);
});

test('buildInboxEnvelope: approval_resolved (approve + executed) — result rides on the wire', () => {
  const env = buildInboxEnvelope('system.approval', 'agt-oracle', 'Approved + executed', {
    type: 'approval_resolved',
    approvalId: 'a-ok-1',
    decision: 'approve',
    resolvedBy: 'human:usr-op-1',
    result: { messageId: 'gmail-123', sentTo: ['ceo@acme.com'] },
  });
  assert.equal(env.decision, 'approve');
  assert.deepEqual(env.result, { messageId: 'gmail-123', sentTo: ['ceo@acme.com'] });
  // approvalReason + failureDetail omitted on success.
  assert.equal('approvalReason' in env, false);
  assert.equal('failureDetail' in env, false);
});

test('buildInboxEnvelope: approval_resolved (approve + carry-out FAILED) — failureDetail rides', () => {
  const env = buildInboxEnvelope('system.approval', 'agt-oracle', 'Approved but failed', {
    type: 'approval_resolved',
    approvalId: 'a-fail-1',
    decision: 'approve',
    failureDetail: 'SMTP 550: user@x does not exist',
  });
  assert.equal(env.failureDetail, 'SMTP 550: user@x does not exist');
  assert.equal('result' in env, false);
});

test('buildInboxEnvelope: approval_expired — expiredAt rides on the wire', () => {
  const env = buildInboxEnvelope('system.approval', 'agt-oracle', 'Approval expired', {
    type: 'approval_expired',
    approvalId: 'a-exp-1',
    expiredAt: '2026-06-01T08:00:00.000Z',
  });
  assert.equal(env.type, 'approval_expired');
  assert.equal(env.approvalId, 'a-exp-1');
  assert.equal(env.expiredAt, '2026-06-01T08:00:00.000Z');
  // Decision / resolver / reason / result NOT applicable on expiry.
  assert.equal('decision' in env, false);
  assert.equal('resolvedBy' in env, false);
});

test('buildInboxEnvelope: typed fields are OMITTED when no `type` is set (legacy default)', () => {
  const env = buildInboxEnvelope('agent.alice', 'agent.bob', 'plain prose');
  assert.equal('type' in env, false);
  assert.equal('approvalId' in env, false);
  assert.equal('decision' in env, false);
  assert.equal('result' in env, false);
});

test('publishInbox: routes a system.approval → recipient typed envelope through the inbox subject', async () => {
  const published: Array<{ subject: string; body: string }> = [];
  const ctx = {
    js: { publish: async (subject: string, payload: Uint8Array) => {
      published.push({ subject, body: new TextDecoder().decode(payload) });
      return undefined;
    } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test',
    senderId: 'system.approval',
    ensureStream: async () => {},
  };
  await publishInbox(ctx, 'agt-oracle', 'Approved + executed', {
    type: 'approval_resolved',
    approvalId: 'a-1',
    decision: 'approve',
    resolvedBy: 'human:usr-op-1',
    result: { ok: true },
  });
  // The DM conv-subject fan-out is for true DMs; the inbox subject is the
  // one the worker's inbox-receive loop reads.
  const inboxSubject = published.find((p) => p.subject === 't.ws-test.agents.inbox.agt-oracle');
  assert.ok(inboxSubject, 'inbox publish landed on the recipient subject');
  const parsed = JSON.parse(inboxSubject!.body);
  assert.equal(parsed.type, 'approval_resolved');
  assert.equal(parsed.approvalId, 'a-1');
  assert.equal(parsed.decision, 'approve');
  assert.equal(parsed.resolvedBy, 'human:usr-op-1');
  assert.deepEqual(parsed.result, { ok: true });
});

test('publishInbox: returns the envelope (caller can log the id / reuse the timestamp)', async () => {
  const ctx = {
    js: { publish: async () => undefined },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  const env = await publishInbox(ctx, 'agent.bob', 'msg', { runId: 'r1' });
  assert.equal(env.from, 'agent.alice');
  assert.equal(env.to, 'agent.bob');
  assert.equal(env.runId, 'r1');
  assert.ok(env.id);
});

// ── MESSAGING-DELIVERY-AUDIT §F4 — durable commit: msgID dedup + bounded retry ──────────────────
// The committed reply must not silently vanish on a transient publish blip. publishInbox now stamps
// the JetStream msgID (= the envelope id, idempotent under the stream's duplicate_window) and retries
// a transient failure; it still THROWS after exhausting (the caller's surface-don't-swallow contract).

test('publishInbox: stamps msgID = the envelope id on every publish (idempotent commit, §F4)', async () => {
  const calls: Array<{ subject: string; opts: any }> = [];
  const ctx = {
    js: { publish: async (subject: string, _payload: Uint8Array, opts?: any) => { calls.push({ subject, opts }); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-1',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  const env = await publishInbox(ctx, 'agent.bob', 'hi', { runId: 'r1' }); // true DM → conv + inbox publishes
  assert.ok(calls.length >= 2, 'DM fans out to conv + inbox');
  for (const c of calls) assert.equal(c.opts?.msgID, env.id, 'each publish dedups on the envelope id');
});

test('publishInbox: retries a transient publish failure, then succeeds (§F4 durability)', async () => {
  let attempts = 0;
  const ctx = {
    js: { publish: async (_s: string, _p: Uint8Array, _o?: any) => {
      attempts++;
      if (attempts === 1) throw new Error('transient: no responders for stream');
      return undefined;
    } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-1',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  // channel target → exactly one logical publish; first attempt throws, retry succeeds.
  const env = await publishInbox(ctx, 'channel.grp-x', 'reply', { runId: 'r1' });
  assert.ok(env.id);
  assert.equal(attempts, 2, 'one retry after the transient failure');
});

test('publishInbox: throws after exhausting retries (surface-don\'t-swallow contract preserved)', async () => {
  let attempts = 0;
  const ctx = {
    js: { publish: async () => { attempts++; throw new Error('persistent: stream not found'); } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-1',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await assert.rejects(() => publishInbox(ctx, 'channel.grp-x', 'reply', {}), /persistent/);
  assert.equal(attempts, 3, 'bounded at 3 attempts');
});

// ── PERF-HOT-PATH §5.2 — DM dual-stream publish parallelism ──────────────────

test('publishInbox: DM fan-out is parallel (wall-clock ≈ slowest single publish, not sum)', async () => {
  // Two slow publishes (50ms each) — if serial, total ≥100ms; if parallel,
  // total ≈50ms + scheduling slack. Threshold 75ms catches a regression to
  // sequential await without flaking on CI jitter.
  const SLOW = 50;
  const ctx = {
    js: { publish: async () => { await new Promise<void>((r) => setTimeout(r, SLOW)); return undefined; } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  const t0 = Date.now();
  await publishInbox(ctx, 'agent.bob', 'hi', { runId: 'r-perf' });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < SLOW * 1.5,
    `expected parallel publish (<${SLOW * 1.5}ms), got ${elapsed}ms — likely regressed to sequential await`);
});

test('publishInbox: DM publish failure surfaces (fast-fail, not best-effort)', async () => {
  // Per D-PERF-5: DM publish failure is user-visible UX and must surface to
  // the caller (tool returns error text to the model). Promise.all rejects on
  // the first failure, preserving the pre-patch sequential-await contract.
  const ctx = {
    js: { publish: async (subject: string) => {
      if (subject.includes('.agents.dm.')) throw new Error('dm-publish-failed');
      return undefined;
    } },
    enc: (s: string) => new TextEncoder().encode(s),
    workspaceId: 'ws-test-001',
    senderId: 'agent.alice',
    ensureStream: async () => {},
  };
  await assert.rejects(
    () => publishInbox(ctx, 'agent.bob', 'msg', {}),
    /dm-publish-failed/,
    'a publish failure must propagate — DM is not best-effort telemetry',
  );
});
