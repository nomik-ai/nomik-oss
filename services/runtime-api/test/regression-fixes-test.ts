#!/usr/bin/env tsx
// PR5.2 — regression tests for the 14 fixes from the operator's bug map.
//
// Each suite locks the contract of an already-fixed bug so a future change
// can't silently re-introduce it. Failures here mean a regression, not a new
// feature — read the linked commit / spec before "fixing forward".
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:regression-fixes

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LiveTurnTracker, groupTurns } from '../src/infrastructure/messaging/ActivityTrace';
import type { WorkerEvent } from '../src/infrastructure/messaging/ActivityTrace';
import { makeActivityChannelFilter } from '../src/infrastructure/messaging/activityChannelFilter';
import { sanitizeRoleName } from '../src/domain/hire/HireRequest';
import type { AgentEvent } from '../src/domain/messaging/AgentEvent';

// ── D-ACT-TRACE-PERTHREAD — LiveTurnTracker per-thread isolation ─────────
//
// The race: agent calls request_approval naming itself approver → triggers a
// system-thread inbox → system inbox_recv resets the agent's `current` map →
// the user-thread's in-flight tool_use lines are LOST → snapshot falls back
// to the prior turn's trace from the ring → wrong trace embedded on the
// user's reply. Pre-fix the tracker was keyed by agentId only; the fix
// re-keys by (agentId, threadId).

function evt(over: Partial<WorkerEvent> & Pick<WorkerEvent, 'agent' | 'event' | 't' | 'thread'>): WorkerEvent {
  return { ...over } as WorkerEvent;
}

test('LiveTurnTracker: concurrent threads on the same agent keep their own turns', () => {
  const tracker = new LiveTurnTracker();
  // Thread A starts a turn with a tool.
  tracker.feed(evt({ agent: 'agt-1', thread: 't-A', event: 'inbox_recv', t: '1' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-A', event: 'tool_use', tool: 'agent_list', t: '2' }));
  // Thread B starts a separate turn with a different tool. (Avoid
  // messaging tools — they're hidden from the trace by lineFor's
  // MESSAGING_TOOLS regex so they don't drive the assertion.)
  tracker.feed(evt({ agent: 'agt-1', thread: 't-B', event: 'inbox_recv', t: '3' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-B', event: 'tool_use', tool: 'channel_list', t: '4' }));

  const snapA = tracker.snapshot('agt-1', 't-A');
  const snapB = tracker.snapshot('agt-1', 't-B');
  assert.ok(snapA && snapB);
  // Both turns have their own tool line — the cross-thread reset bug would
  // have collapsed both into one shared turn.
  assert.equal(snapA!.tools, 1);
  assert.equal(snapB!.tools, 1);
  // tool_use lines carry a `label` field (not `text`); distinct tools must
  // produce distinct labels → confirms each thread has its OWN turn slot.
  assert.notEqual(snapA!.lines[0]?.label ?? '', snapB!.lines[0]?.label ?? '');
});

test('LiveTurnTracker: system inbox_recv on a different thread does NOT reset the user thread', () => {
  // The repro shape: user thread accumulates tools; system thread fires
  // inbox_recv (which used to reset the SHARED current map). Per-thread
  // keying isolates the system thread from the user thread.
  const tracker = new LiveTurnTracker();
  tracker.feed(evt({ agent: 'agt-1', thread: 'user-thread', event: 'inbox_recv', t: '1' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 'user-thread', event: 'tool_use', tool: 'agent_list', t: '2' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 'user-thread', event: 'tool_use', tool: 'channel_list', t: '3' }));

  // System thread fires inbox_recv mid-user-turn.
  tracker.feed(evt({ agent: 'agt-1', thread: 'system.board.agt-1', event: 'inbox_recv', t: '4' }));

  // User thread's snapshot still has BOTH tools — the reset only affected
  // the system thread's slot.
  const snap = tracker.snapshot('agt-1', 'user-thread');
  assert.ok(snap);
  assert.equal(snap!.tools, 2);
});

test('LiveTurnTracker: turn_result moves the turn to recent ring (still snapable)', () => {
  const tracker = new LiveTurnTracker();
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'inbox_recv', t: '1' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'tool_use', tool: 'agent_list', t: '2' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'turn_result', t: '3', cost_usd: 0.01 }));

  const snap = tracker.snapshot('agt-1', 't-1');
  assert.ok(snap, 'finished turn is still snapable from the ring');
  assert.equal(snap!.tools, 1);
  assert.equal(snap!.costUsd, 0.01);
});

test('LiveTurnTracker: snapshot without threadId (legacy callers) still returns a turn', () => {
  // The fallback path is documented as "liable to mis-attribute under
  // concurrent turns" but must NOT crash + must return SOMETHING when the
  // agent has any turn at all.
  const tracker = new LiveTurnTracker();
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'inbox_recv', t: '1' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'tool_use', tool: 'agent_list', t: '2' }));
  const snap = tracker.snapshot('agt-1');
  assert.ok(snap);
  assert.equal(snap!.tools, 1);
});

test('LiveTurnTracker: events without a thread are ignored (lifecycle)', () => {
  // worker_start / persona_loaded / runtime_identity have no `thread` and
  // must NOT participate in turn tracking. Pre-D-ACT-TRACE-PERTHREAD they
  // would have leaked into the shared `current` map.
  const tracker = new LiveTurnTracker();
  tracker.feed({ agent: 'agt-1', event: 'worker_start', t: '1' } as WorkerEvent);
  tracker.feed({ agent: 'agt-1', event: 'persona_loaded', t: '2' } as WorkerEvent);
  // No turns started → snapshot is undefined.
  assert.equal(tracker.snapshot('agt-1', 't-anywhere'), undefined);
});

// ── SKILL-IN-CHAT — applied/loaded team skills ride the durable trace as "skill used" ───
//
// Two paths reach the chat: the INFLUENCE path (the worker inline-pushed a skill's RULES; the engine
// yields a `skill_applied` event — no visible tool call) and the PULL path (the agent calls skill_load).
// Both record a deduped SkillRef on the turn (drives the bubble chip) and a 'skill'-kind trace line.

test('LiveTurnTracker: skill_applied (influence path) records the skill + a skill line, not a tool', () => {
  const tracker = new LiveTurnTracker();
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'inbox_recv', t: '1' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'skill_applied', skill: 'catch-up-on-the-inbox', title: 'Catch up on the inbox', t: '2' }));
  const snap = tracker.snapshot('agt-1', 't-1');
  assert.ok(snap);
  assert.equal(snap!.tools, 0, 'an applied skill is framing the agent followed, not a tool call');
  assert.deepEqual(snap!.skills, [{ name: 'catch-up-on-the-inbox', title: 'Catch up on the inbox' }]);
  assert.equal(snap!.lines.length, 1);
  assert.equal(snap!.lines[0].kind, 'skill');
  assert.equal(snap!.lines[0].label, 'Applied skill "Catch up on the inbox"');
});

test('LiveTurnTracker: skill_load (pull path) records the skill + dedups with an influence push of the same skill', () => {
  const tracker = new LiveTurnTracker();
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'inbox_recv', t: '1' }));
  // The influence push surfaces the skill, then the agent loads the full doc via the MCP tool.
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'skill_applied', skill: 'draft-a-reply', title: 'Draft a reply', t: '2' }));
  tracker.feed(evt({ agent: 'agt-1', thread: 't-1', event: 'tool_use', tool: 'mcp__skills__skill_load', input: { name: 'draft-a-reply' }, t: '3' }));
  const snap = tracker.snapshot('agt-1', 't-1');
  assert.ok(snap);
  // One chip — deduped by slug — but skill_load IS a real tool call, so it's still counted as a tool.
  assert.deepEqual(snap!.skills, [{ name: 'draft-a-reply', title: 'Draft a reply' }]);
  assert.equal(snap!.tools, 1, 'skill_load is a tool; skill_applied is not');
  assert.equal(snap!.lines.filter((l) => l.kind === 'skill').length, 2, 'an applied line + a loaded line');
});

test('groupTurns: reconstructs applied skills from activity history (durable backfill, titleized fallback)', () => {
  const turns = groupTurns([
    evt({ agent: 'agt-1', thread: 't-1', event: 'inbox_recv', t: '1' }),
    // No `title` on the wire → the slug is titleized for display.
    evt({ agent: 'agt-1', thread: 't-1', event: 'skill_applied', skill: 'catch-up-on-the-inbox', t: '2' }),
    evt({ agent: 'agt-1', thread: 't-1', event: 'turn_result', t: '3', cost_usd: 0.02 }),
  ]);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].skills, [{ name: 'catch-up-on-the-inbox', title: 'Catch up on the inbox' }]);
});

// ── D-ACT-ADMIN-TURN (refined 2026-05-27) — channel-scoped admin turns surface ─
//
// AgentActivityWebSocketService's makeChannelFilter scopes events by channel. A
// system-triggered (`kind: 'admin'`) turn that is SCOPED TO THIS CHANNEL (an agent
// reacting to a hire/approval/board notification that pertains here) now surfaces —
// operators want that live activity visible. Only a channel-LESS admin event (global
// board chatter with no home channel) is dropped so it can't leak into every channel.

test('channel filter: undefined channelId → always-pass (no filter)', () => {
  const f = makeActivityChannelFilter(undefined);
  assert.equal(f(JSON.stringify({ event: 'tool_use', channel: 'c-1' })), true);
  assert.equal(f(JSON.stringify({ event: 'tool_use', kind: 'admin' })), true);
});

test('channel filter: kind:"admin" SCOPED to this channel → PASS; channel-less admin → DROP', () => {
  const f = makeActivityChannelFilter('c-1');
  assert.equal(f(JSON.stringify({ event: 'tool_use', kind: 'admin', channel: 'c-1' })), true);  // scoped here → show
  assert.equal(f(JSON.stringify({ event: 'tool_use', kind: 'admin', channel: 'c-2' })), false); // other channel → drop
  assert.equal(f(JSON.stringify({ event: 'tool_use', kind: 'admin' })), false);                 // no home channel → drop
});

test('channel filter: events without channel field → PASS (lifecycle)', () => {
  const f = makeActivityChannelFilter('c-1');
  assert.equal(f(JSON.stringify({ event: 'worker_start' })), true);
  assert.equal(f(JSON.stringify({ event: 'persona_loaded' })), true);
});

test('channel filter: channel match → PASS, mismatch → DROP', () => {
  const f = makeActivityChannelFilter('c-1');
  assert.equal(f(JSON.stringify({ event: 'tool_use', channel: 'c-1' })), true);
  assert.equal(f(JSON.stringify({ event: 'tool_use', channel: 'c-2' })), false);
});

test('channel filter: malformed JSON → PASS (parser regression must not blackhole)', () => {
  const f = makeActivityChannelFilter('c-1');
  assert.equal(f('not json'), true);
  assert.equal(f(''), true);
});

// ── H9 — em-dash sanitization at the aggregate boundary ──────────────────
//
// Pre-PR1 the role was sanitized at agents-api /_s2s/hire (too late — the
// approval KV held the raw em-dash version). Now sanitization happens in
// the HireRequest aggregate factory so every downstream consumer sees the
// same canonical value.

test('sanitizeRoleName: em-dash, en-dash, special chars all normalized', () => {
  assert.equal(sanitizeRoleName('CFO — Chief Financial Officer'), 'CFO - Chief Financial Officer');
  assert.equal(sanitizeRoleName('Data–Engineer'), 'Data-Engineer');
  assert.equal(sanitizeRoleName('Lead/DevOps!'), 'Lead DevOps');
  assert.equal(sanitizeRoleName('   spaces   collapsed  '), 'spaces collapsed');
});

test('sanitizeRoleName: truncates at 100 chars (prevents pathological PG-row payloads)', () => {
  const long = 'Engineer'.repeat(50);
  assert.equal(sanitizeRoleName(long).length, 100);
});

test('sanitizeRoleName: empty/whitespace-only/all-special-chars → empty string', () => {
  assert.equal(sanitizeRoleName(''), '');
  assert.equal(sanitizeRoleName('   '), '');
  assert.equal(sanitizeRoleName('!!!'), '');
  assert.equal(sanitizeRoleName('@@@'), '');
});

// ── BUG.2 fix — events WS filter prefers workspaceId over resolver lookup ──
//
// Pre-fix, AgentEventsWebSocketService dropped any event whose agentId wasn't
// in AGENT_WORKSPACE_RESOLVER's in-memory cache. For freshly-created agents
// (e.g., a hire approval emitted via watchBoard on a Nomik that had been
// added after runtime-api boot AND evicted from the LRU), the kind:'approval'
// event silently vanished → "Approvals waiting on you" dock stayed stale
// after the operator clicked Approve.
//
// The fix adds `workspaceId?: string` to the AgentEvent envelope. Emit sites
// stamp it (the watchBoard subscribers do). The WS filter prefers it over
// the resolver lookup → no cache-miss drops.
//
// This test locks the TYPE contract + the in-spirit predicate the WS runs.

function pickWorkspaceId(event: AgentEvent, resolverGet: (id: string) => string | undefined): string | undefined {
  return event.workspaceId ?? (event.agentId ? resolverGet(event.agentId) : undefined);
}

test('events WS filter: direct workspaceId match wins over resolver lookup', () => {
  const event: AgentEvent = {
    ts: '2026-05-26',
    kind: 'approval',
    workspaceId: 'ws-A',
    agentId: 'agt-oracle',
    event: 'approved',
  };
  // Resolver intentionally MISSES — pre-fix this would drop the event.
  const cacheMissResolver = (_id: string) => undefined;
  assert.equal(pickWorkspaceId(event, cacheMissResolver), 'ws-A');
});

test('events WS filter: falls back to resolver when workspaceId absent', () => {
  const event: AgentEvent = {
    ts: '2026-05-26',
    kind: 'activity',
    agentId: 'agt-oracle',
    event: 'tool_use',
    // No workspaceId — legacy emit site (worker_event path).
  };
  const resolver = (id: string) => (id === 'agt-oracle' ? 'ws-A' : undefined);
  assert.equal(pickWorkspaceId(event, resolver), 'ws-A');
});

test('events WS filter: BOTH absent → undefined → event drops (fail-closed)', () => {
  const event: AgentEvent = {
    ts: '2026-05-26',
    kind: 'activity',
    event: 'lifecycle',
    // No workspaceId, no agentId — pre-existing fail-closed behavior preserved.
  };
  assert.equal(pickWorkspaceId(event, () => 'ws-anywhere'), undefined);
});

test('events WS filter: cross-workspace event (workspaceId=B) DROPS for ctx=A', () => {
  const event: AgentEvent = {
    ts: '2026-05-26',
    kind: 'approval',
    workspaceId: 'ws-B',
    agentId: 'agt-x',
  };
  const ctxWorkspace = 'ws-A';
  const resolved = pickWorkspaceId(event, () => undefined);
  assert.notEqual(resolved, ctxWorkspace); // would be dropped by `if (resolved !== ctx.workspaceId) return`
});
