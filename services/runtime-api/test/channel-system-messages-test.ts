#!/usr/bin/env tsx
// Unit tests — channel system messages.
//
// Covers the pure `diffChannel(prev | null, next | null, actor)` helper across all three lifecycle
// endpoints (creation = null → channel, archive = channel → null, update = diff of two channels).
// Every spec'd event → exactly one row with the right shape. Multi-add fanout → one row. Empty
// diff → no row. GLOBAL channel member-delta → no-op (title / policy mutations still emit).
//
// Spec: docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api exec tsx --test test/channel-system-messages-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Channel, ChannelPolicy } from '../src/domain/messaging/Channel';
import { DEFAULT_POLICY, GLOBAL_CHANNEL_ID } from '../src/domain/messaging/Channel';
import { diffChannel } from '../src/domain/messaging/diffChannel';

// ── fixtures ─────────────────────────────────────────────────────────────────

const ACTOR = 'usr-op-1';
const WS = 'ws-1';

function mkChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 'grp.alpha',
    kind: 'group',
    title: 'alpha',
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-oracle', kind: 'agent' },
    ],
    policy: { ...DEFAULT_POLICY },
    createdAt: new Date('2026-05-26T10:00:00Z').toISOString(),
    createdBy: ACTOR,
    workspaceId: WS,
    ...overrides,
  };
}

// ── diffChannel: members ─────────────────────────────────────────────────────

test('diffChannel: single add by operator → one member_added row with targetIds', () => {
  const before = mkChannel();
  const after = mkChannel({
    members: [...before.members, { id: 'agt-cfo', kind: 'agent' }],
  });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'system');
  assert.equal(rows[0].event, 'member_added');
  assert.equal(rows[0].actorId, ACTOR);
  assert.deepEqual(rows[0].targetIds, ['agt-cfo']);
  assert.equal(rows[0].channelId, before.id);
});

test('diffChannel: multi-add in one call → ONE row carrying all targetIds (no fanout)', () => {
  const before = mkChannel();
  const after = mkChannel({
    members: [
      ...before.members,
      { id: 'agt-cfo', kind: 'agent' },
      { id: 'agt-cto', kind: 'agent' },
      { id: 'agt-dora', kind: 'agent' },
    ],
  });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'member_added');
  assert.deepEqual(rows[0].targetIds?.sort(), ['agt-cfo', 'agt-cto', 'agt-dora'].sort());
});

test('diffChannel: single remove → one member_removed row', () => {
  const before = mkChannel({
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-oracle', kind: 'agent' },
      { id: 'agt-cfo', kind: 'agent' },
    ],
  });
  const after = mkChannel(); // cfo removed
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'member_removed');
  assert.deepEqual(rows[0].targetIds, ['agt-cfo']);
});

test('diffChannel: actor adds themselves alone → member_joined (not member_added)', () => {
  const before = mkChannel({
    members: [{ id: 'agt-oracle', kind: 'agent' }],
  });
  const after = mkChannel({
    members: [...before.members, { id: 'agt-stranger', kind: 'agent' }],
  });
  const rows = diffChannel(before, after, 'agt-stranger');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'member_joined');
  assert.equal(rows[0].actorId, 'agt-stranger');
  // self-join carries no targetIds — the actor IS the target
  assert.equal(rows[0].targetIds, undefined);
});

test('diffChannel: actor removes themselves alone → member_left (not member_removed)', () => {
  const before = mkChannel({
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-oracle', kind: 'agent' },
    ],
  });
  const after = mkChannel({
    members: [{ id: ACTOR, kind: 'human' }],
  });
  const rows = diffChannel(before, after, 'agt-oracle');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'member_left');
  assert.equal(rows[0].actorId, 'agt-oracle');
  assert.equal(rows[0].targetIds, undefined);
});

test('diffChannel: simultaneous add + remove in one mutation → two rows', () => {
  const before = mkChannel({
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-old', kind: 'agent' },
    ],
  });
  const after = mkChannel({
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-new', kind: 'agent' },
    ],
  });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 2);
  const events = rows.map((r) => r.event).sort();
  assert.deepEqual(events, ['member_added', 'member_removed']);
});

// ── diffChannel: title + policy ──────────────────────────────────────────────

test('diffChannel: title change → title_changed row with detail.title', () => {
  const before = mkChannel({ title: 'old' });
  const after = mkChannel({ title: 'new' });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'title_changed');
  assert.equal(rows[0].detail?.title, 'new');
  assert.equal(rows[0].actorId, ACTOR);
});

test('diffChannel: policy change → policy_changed row carrying the new policy', () => {
  const before = mkChannel();
  const newPolicy: ChannelPolicy = { ...before.policy, trigger: 'all', responder: 'lead' };
  const after = mkChannel({ policy: newPolicy });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'policy_changed');
  assert.equal(rows[0].detail?.policy?.trigger, 'all');
  assert.equal(rows[0].detail?.policy?.responder, 'lead');
});

test('diffChannel: title trim-equal update produces no row', () => {
  const before = mkChannel({ title: 'alpha' });
  const after = mkChannel({ title: '  alpha  ' });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 0);
});

test('diffChannel: identical input → empty array (no empty rows)', () => {
  const before = mkChannel();
  const after = mkChannel(); // structurally identical
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 0);
});

// ── GLOBAL channel: member-delta is a no-op; title/policy still emit ─────────

test('diffChannel: GLOBAL channel member-delta is silent (no system row)', () => {
  const before: Channel = {
    id: GLOBAL_CHANNEL_ID,
    kind: 'global',
    title: 'general',
    members: [{ id: 'agt-oracle', kind: 'agent' }],
    policy: { ...DEFAULT_POLICY, trigger: 'all', responder: 'lead' },
    createdAt: new Date(0).toISOString(),
    createdBy: 'system',
    workspaceId: WS,
  };
  const after: Channel = { ...before, members: [...before.members, { id: 'agt-cfo', kind: 'agent' }] };
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 0);
});

test('diffChannel: GLOBAL channel title change DOES emit', () => {
  const before: Channel = {
    id: GLOBAL_CHANNEL_ID,
    kind: 'global',
    title: 'general',
    members: [],
    policy: { ...DEFAULT_POLICY },
    createdAt: new Date(0).toISOString(),
    createdBy: 'system',
    workspaceId: WS,
  };
  const after: Channel = { ...before, title: 'lobby' };
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'title_changed');
});

// ── lifecycle endpoints: created (null → ch) + archived (ch → null) ──────────

test('diffChannel(null, channel, actor): founding members ride as targetIds (actor excluded)', () => {
  const ch = mkChannel({
    members: [
      { id: ACTOR, kind: 'human' },
      { id: 'agt-oracle', kind: 'agent' },
      { id: 'agt-cfo', kind: 'agent' },
    ],
  });
  const rows = diffChannel(null, ch, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'channel_created');
  assert.equal(rows[0].actorId, ACTOR);
  // targetIds excludes the actor
  assert.deepEqual(rows[0].targetIds?.sort(), ['agt-cfo', 'agt-oracle']);
  assert.equal(rows[0].detail?.title, 'alpha');
});

test('diffChannel(null, channel, actor): solo-actor channel → no targetIds field', () => {
  const ch = mkChannel({ members: [{ id: ACTOR, kind: 'human' }] });
  const rows = diffChannel(null, ch, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].targetIds, undefined);
});

test('diffChannel(channel, null, actor): produces an archived row with detail.archived=true', () => {
  const ch = mkChannel();
  const rows = diffChannel(ch, null, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'archived');
  assert.equal(rows[0].actorId, ACTOR);
  assert.equal(rows[0].detail?.archived, true);
  assert.equal(rows[0].channelId, 'grp.alpha');
});

test('diffChannel(null, null, actor) and diffChannel(_, _, _) shape invariants', () => {
  // Both-null is a degenerate input — return [], don't throw.
  assert.deepEqual(diffChannel(null, null, ACTOR), []);
});

// ── shape invariants ─────────────────────────────────────────────────────────

test('every emitted row carries kind=system, an id, timestamp, channelId, event, actorId', () => {
  const rows = [
    ...diffChannel(null, mkChannel(), ACTOR),
    ...diffChannel(mkChannel(), null, ACTOR),
    ...diffChannel(
      mkChannel(),
      mkChannel({
        title: 'renamed',
        members: [...mkChannel().members, { id: 'agt-cfo', kind: 'agent' }],
      }),
      ACTOR,
    ),
  ];
  assert.ok(rows.length >= 4);
  for (const r of rows) {
    assert.equal(r.kind, 'system');
    assert.ok(r.id);
    assert.ok(r.timestamp);
    assert.ok(r.channelId);
    assert.ok(r.event);
    assert.ok(r.actorId);
  }
});

// ── mentionPolicy (added by parallel session) is part of the policy comparison ───────────────

test('diffChannel: mentionPolicy change → policy_changed row', () => {
  const before = mkChannel();
  const after = mkChannel({ policy: { ...before.policy, mentionPolicy: 'auto-add' } });
  const rows = diffChannel(before, after, ACTOR);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'policy_changed');
});
