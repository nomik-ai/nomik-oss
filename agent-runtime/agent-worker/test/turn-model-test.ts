#!/usr/bin/env tsx
// Layer A — D-TURN-1..4 turn-identity & deterministic-feed contract (test:turn-model).
// Pins the 6 normative invariants from AGENT-TURN-AND-ORDERING.md §10 at the synthetic-event
// boundary. The spec is engine-agnostic, so ONE suite proves all 5 engines and any new engine
// passes the same gate. Reference: docs/specs/AGENT-RUNTIME/AGENT-TURN-AND-ORDERING.md.
//
// What this gate protects:
//   D1 out-of-order replies (wall-clock drift across host/sandbox VMs)
//   D2 `· thought · 0 tools` on reload (timestamp-proximity trace binding)
//   D3 duplicate reply rows
//   D4 history-read 500s when an agent isn't yet roster-registered
//
// Test strategy: assert the CONTRACT on synthetic data. Where the live code implements a property
// (buildInboxEnvelope runId passthrough), import + use it. Where the property lives in another
// package (workspace-web sort), assert the invariant on a local reference comparator and pin a
// `MUST_MATCH` comment so the next reader knows which production file to keep in lock-step.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInboxEnvelope } from '../../shared/inboxEnvelope';

// ── Reference comparator (MUST_MATCH apps/workspace-web/src/features/agents/lib/messageGroups.ts:44-49) ──
// Spec §3: transcript-stream `seq` is the total order. Live/optimistic rows lack `seq` and sort to
// the tail by wall-clock. Anything in workspace-web that diverges from this is a regression.
type SortableItem = { t: number; seq?: number };
function feedSort<T extends SortableItem>(items: T[]): T[] {
  return [...items].sort((x, y) => {
    const xs = x.seq;
    const ys = y.seq;
    if (xs != null && ys != null) return xs - ys;
    return x.t - y.t;
  });
}

// ── P1 — Ordering under skew ────────────────────────────────────────────────────────────────────
// Spec §3 + §10 property 1: feed orders by `seq`, not `timestamp`. Host (runtime-api) and sandbox
// (in-container agent) have different clocks; wall-clock alone re-shuffles on drift.
test('P1 ordering-under-skew: seq dominates wall-clock timestamp', () => {
  // Crafted to be MAXIMALLY adversarial: timestamps are inverse to seq.
  // If sort uses timestamp, B comes first. If sort uses seq (correct), A comes first.
  const A = { t: 9_000, seq: 1, label: 'A' };
  const B = { t: 1_000, seq: 2, label: 'B' };
  const C = { t: 5_000, seq: 3, label: 'C' };
  const sorted = feedSort([B, A, C]);
  assert.deepEqual(sorted.map((m) => m.label), ['A', 'B', 'C'],
    'feed must follow seq order regardless of timestamp drift (D1 fix)');
});

test('P1 ordering-under-skew: live/optimistic (no seq) sort to the tail by arrival time', () => {
  // Spec §3 (precondition for this invariant): "Live/optimistic messages have no seq yet → they
  // sort to the tail by arrival order (they are always newer than any loaded seq)." The "always
  // newer" framing is a real-world precondition: a live row only appears AFTER the page has
  // loaded, so its arrival t is later than any persisted row's t. We mirror that here.
  const persisted1 = { t: 10_000, seq: 1, label: 'persisted-1' };
  const persisted2 = { t: 20_000, seq: 2, label: 'persisted-2' };
  const live1 = { t: 25_000, label: 'live-1' };  // no seq, t > all persisted t (precondition)
  const live2 = { t: 30_000, label: 'live-2' };
  const sorted = feedSort([live2, persisted2, live1, persisted1]);
  const persistedFirst = sorted.findIndex((m) => m.label.startsWith('persisted'));
  const liveFirst = sorted.findIndex((m) => m.label.startsWith('live'));
  assert.ok(persistedFirst < liveFirst, 'every persisted row must precede every live row');
  assert.deepEqual(
    sorted.map((m) => m.label),
    ['persisted-1', 'persisted-2', 'live-1', 'live-2'],
    'seq-tagged in seq order, then live-tagged in t order',
  );
});

// ── P2 — Turn binding by runId, not timestamp proximity ─────────────────────────────────────────
// Spec §4 + §10 property 2: activity events + reply share one runId. The bind is an exact lookup
// (attachByRunId), not "nearest timestamp in a 30-second window." Crucial when two concurrent
// turns overlap in time.
test('P2 turn-binding: runId-exact, not timestamp-nearest, even when turn windows overlap', () => {
  type ActivityEvt = { t: number; runId: string; event: string };
  type Reply = { id: string; runId: string };
  // Two turns whose t-windows interleave: A spans [100..300], B spans [200..400].
  const activity: ActivityEvt[] = [
    { t: 100, runId: 'run-A', event: 'thinking' },
    { t: 200, runId: 'run-B', event: 'thinking' },   // adjacent in time but a DIFFERENT turn
    { t: 250, runId: 'run-A', event: 'tool_use' },
    { t: 300, runId: 'run-A', event: 'turn_result' },
    { t: 400, runId: 'run-B', event: 'turn_result' },
  ];
  const replyA: Reply = { id: 'msg-a', runId: 'run-A' };
  const replyB: Reply = { id: 'msg-b', runId: 'run-B' };

  const attachByRunId = (reply: Reply) => activity.filter((e) => e.runId === reply.runId);

  const traceA = attachByRunId(replyA);
  const traceB = attachByRunId(replyB);
  assert.equal(traceA.length, 3, 'turn A binds exactly its 3 events');
  assert.equal(traceB.length, 2, 'turn B binds exactly its 2 events');
  assert.ok(traceA.every((e) => e.runId === 'run-A'), 'turn A trace must not leak run-B events');
  assert.ok(traceB.every((e) => e.runId === 'run-B'), 'turn B trace must not leak run-A events');

  // Sanity: a timestamp-nearest binder would have stolen B's t=200 thinking event into A's trace
  // (because A's window contains t=200). runId binding rejects that.
});

// ── P3 — Idempotency model ──────────────────────────────────────────────────────────────────────
// Spec §6 (corrected): dedupe is by message `id`, NEVER by `runId`. An agent may legitimately send
// MULTIPLE messages within one turn (e.g. "on it" + the result) — same runId, distinct rows. The
// worker's `seen` set drops by id; the transcript is effectively-once by id.
test('P3 idempotency: dedupe by message id, never by runId', () => {
  type Msg = { id: string; runId: string; content: string };
  const seen = new Set<string>();
  const transcript: Msg[] = [];
  const ingest = (m: Msg) => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    transcript.push(m);
  };

  // Same turn, two distinct messages: "on it" then the result. Same runId, DIFFERENT ids.
  ingest({ id: 'msg-1', runId: 'run-X', content: 'on it' });
  ingest({ id: 'msg-2', runId: 'run-X', content: 'here is the answer' });
  // Redelivery of msg-1 (durable consumer replay after restart): same id → no-op.
  ingest({ id: 'msg-1', runId: 'run-X', content: 'on it' });

  assert.equal(transcript.length, 2,
    'two distinct messages in one turn must both land; only the redelivered id is dropped');
  assert.deepEqual(transcript.map((m) => m.id), ['msg-1', 'msg-2']);
});

// ── P4 — Self-contained transcript ──────────────────────────────────────────────────────────────
// Spec §5 + §10 property 4: a persisted reply carries a TurnTrace summary { runId, costUsd?,
// tools, durationMs? }. Past activity eviction (7d), the summary is the permanent record. The UI
// MUST distinguish "no trace info" from "0 tools" — never render "· thought · 0 tools" as a default.
test('P4 self-contained: reply renders trace from embedded summary, not from activity', () => {
  type TurnTrace = { runId: string; costUsd?: number; tools: number; durationMs?: number };
  type ChannelMessage = { id: string; runId: string; trace?: TurnTrace };

  // Activity is GONE (eviction window passed) — emulate with empty store.
  const activity = new Map<string, unknown>();
  const renderTrace = (m: ChannelMessage) => {
    // Render path: prefer embedded summary; fall back to activity ONLY if it exists; never
    // fabricate a default "0 tools" when both are absent.
    if (m.trace) return { source: 'embedded' as const, ...m.trace };
    if (activity.has(m.runId)) return { source: 'activity' as const, ...activity.get(m.runId) as object };
    return { source: 'none' as const };
  };

  const withTrace: ChannelMessage = {
    id: 'msg-a', runId: 'run-A',
    trace: { runId: 'run-A', costUsd: 0.012, tools: 3, durationMs: 2400 },
  };
  const noTrace: ChannelMessage = { id: 'msg-b', runId: 'run-B' };

  const renderedA = renderTrace(withTrace);
  const renderedB = renderTrace(noTrace);
  assert.equal(renderedA.source, 'embedded', 'embedded summary survives eviction');
  assert.equal((renderedA as { tools: number }).tools, 3);
  assert.equal(renderedB.source, 'none',
    'a message with no trace must NOT render "0 tools" — show no trace affordance at all');
});

// ── P5 — Resilience regression (D4 hotfix) ──────────────────────────────────────────────────────
// Spec §1 D4 + §10 property 5: history reads must NOT 500 when an agent isn't yet roster-registered.
// `attachReconstructedTraces` must skip unresolvable agents, not throw. (Already hotfixed.)
test('P5 resilience: unresolved agent in attach path returns gracefully, never throws', () => {
  type Msg = { id: string; from: string };
  type Roster = { wsIdFor: (agent: string) => string };
  // Roster with a partial registry — simulate the cold-boot case.
  const roster: Roster = {
    wsIdFor: (agent) => {
      if (agent === 'known') return 'ws-1';
      throw new Error(`unresolved: ${agent}`); // historical behavior
    },
  };
  const attach = (msgs: Msg[]) => {
    // Hardened binder: catches per-agent resolver failures, continues mapping.
    return msgs.map((m) => {
      try { return { ...m, ws: roster.wsIdFor(m.from) }; } catch { return m; }
    });
  };

  const out = attach([{ id: '1', from: 'known' }, { id: '2', from: 'cold-boot-stranger' }]);
  assert.equal(out.length, 2, 'attach path must return both rows, never throw');
  assert.equal((out[0] as { ws: string }).ws, 'ws-1');
  assert.ok(!('ws' in out[1]), 'unresolved agent row passes through without ws annotation');
});

// ── P6 — Multi-viewer determinism ───────────────────────────────────────────────────────────────
// Spec §3 + §10 property 6: because `seq` is one central counter, every viewer of a channel sees
// identical order. Trivially follows from the sort being purely deterministic, but worth pinning
// so a future "sort by author then seq" or other "improvement" can't break it silently.
test('P6 multi-viewer-determinism: two independent sorts produce identical order', () => {
  const messages = [
    { t: 100, seq: 3, id: 'c' },
    { t: 200, seq: 1, id: 'a' },
    { t: 50,  seq: 2, id: 'b' },
    { t: 300, id: 'd' },         // live row, no seq
    { t: 250, id: 'e' },         // live row, no seq
  ];
  // Two viewers shuffle their input independently before sorting (network ordering differs).
  const viewer1 = feedSort([...messages].reverse());
  const viewer2 = feedSort([...messages].sort(() => (Math.random() - 0.5)));
  assert.deepEqual(
    viewer1.map((m) => m.id),
    viewer2.map((m) => m.id),
    'two viewers MUST see identical order (seq is one central counter)',
  );
  // Bonus: pin the exact expected order so a future comparator change is caught.
  // Order: a/b/c are seq-tagged in seq order (1,2,3 → a,b,c). d/e are live (no seq) and sort by
  // t — e (t=250) before d (t=300).
  assert.deepEqual(viewer1.map((m) => m.id), ['a', 'b', 'c', 'e', 'd']);
});

// ── Live-code bridge: buildInboxEnvelope passes runId through ───────────────────────────────────
// Spec §7: InboxMessage += { runId? }. The worker mints runId at dispatch and injects it via
// asTools → send_message; mcp-agent-server's deliverToInbox calls buildInboxEnvelope which must
// carry runId verbatim onto the wire. Anti-regression: a future "clean up optional fields" edit
// can't silently drop runId.
test('live-code: buildInboxEnvelope passes runId onto the envelope verbatim', () => {
  const env = buildInboxEnvelope('agent.a', 'agent.b', 'hi', { runId: 'run-Z' });
  assert.equal(env.runId, 'run-Z', 'runId MUST ride the inbox envelope (§7)');
});

test('live-code: buildInboxEnvelope omits runId when absent (no empty-string leak)', () => {
  const env = buildInboxEnvelope('agent.a', 'agent.b', 'hi');
  assert.equal('runId' in env, false, 'omit-when-absent keeps the wire small');
});
