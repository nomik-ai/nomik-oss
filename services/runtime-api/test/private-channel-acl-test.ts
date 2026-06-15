#!/usr/bin/env tsx
// P5 private-channel ACL (#leadership) — the WHOLE access-control rule, proven hermetically.
//
// A private channel enforces access with TWO composed layers, both built from pure functions:
//   1. canViewChannel — the channel-level read fence (current membership). Gives hard-revoke +
//      existence-hiding. Applied host-side at every human read seam (getGroupForCaller → history,
//      live-WS upgrade, getChannel, listChannels) + member-mgmt.
//   2. privateChannelAudience + the platform canViewMessage — every message is stamped with the
//      member-set-at-send-time, so the SAME predicate the rest of the system already runs protects
//      the seams the channel fence can't reach: the agent's in-sandbox raw-NATS read (read_channel)
//      and the inbox/wake fan-out, both of which key off `audience`, never channel membership.
//
// This test locks the security edges of both layers and — crucially — proves WHY both are needed:
// the stamp alone can't hard-revoke a removed member (their old rows still list them in visibleTo),
// and the fence alone can't reach the agent read seam. Together they give exactly the chosen
// semantics: post-join-only history, hard-revoke on removal, non-members blind everywhere.
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:private-channel-acl

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canViewMessage } from '@nomik/platform';
import {
  isChannelMember,
  canViewChannel,
  privateChannelAudience,
  isSystemMessage,
  type Channel,
  type ChannelMessage,
} from '../src/domain/messaging/Channel';

const ALICE = 'p-alice';   // owner/member (human)
const BOB = 'p-bob';       // member (human)
const CAROL = 'p-carol';   // joins later
const MALLORY = 'p-mallory'; // never a member
const CFO_AGENT = 'agent-cfo'; // an explicitly-added agent member

function priv(members: string[]): Channel {
  return {
    id: 'grp.leadership',
    kind: 'group',
    title: 'leadership',
    members: members.map((id) => ({ id, kind: id.startsWith('agent-') ? 'agent' : 'human' })),
    policy: { trigger: 'mention', maxFanout: 25, allowAgentCascade: false, mentionPolicy: 'reject' },
    createdAt: 't', createdBy: ALICE, workspaceId: 'ws1',
    private: true,
  };
}
function open(members: string[]): Channel {
  return { ...priv(members), id: 'grp.general', title: 'general', private: false };
}

// A message as it is STAMPED at send time into a private channel (the single stored copy).
function stamped(channel: Channel, from: string, content = 'board pay number'): ChannelMessage {
  return {
    kind: 'chat', id: `m-${from}`, channelId: channel.id, from, mentions: [], content,
    timestamp: 't', audience: privateChannelAudience(channel, from),
  };
}

// ── Layer 1: canViewChannel — the channel-level read fence ────────────────────────────────────────

test('isChannelMember: member yes, non-member no, undefined viewer no (fail-closed)', () => {
  const c = priv([ALICE, BOB]);
  assert.equal(isChannelMember(c, ALICE), true);
  assert.equal(isChannelMember(c, MALLORY), false);
  assert.equal(isChannelMember(c, undefined), false);
  assert.equal(isChannelMember(c, null), false);
});

test('canViewChannel: an OPEN channel is visible to anyone (incl. a non-member, undefined viewer)', () => {
  const c = open([ALICE]);
  assert.equal(canViewChannel(c, ALICE), true);
  assert.equal(canViewChannel(c, MALLORY), true);
  assert.equal(canViewChannel(c, undefined), true);
});

test('canViewChannel: a PRIVATE channel is visible ONLY to current members', () => {
  const c = priv([ALICE, BOB]);
  assert.equal(canViewChannel(c, ALICE), true, 'member sees it');
  assert.equal(canViewChannel(c, BOB), true, 'member sees it');
  assert.equal(canViewChannel(c, MALLORY), false, 'non-member: 404 / omitted');
  assert.equal(canViewChannel(c, undefined), false, 'anonymous/system: fail-closed');
});

// ── Layer 2: privateChannelAudience + canViewMessage — the per-message stamp ───────────────────────

test('privateChannelAudience: scoped to the full member set + the sender, deduped', () => {
  const a = privateChannelAudience(priv([ALICE, BOB]), ALICE);
  assert.equal(a.mode, 'scoped');
  assert.deepEqual([...a.visibleTo].sort(), [ALICE, BOB].sort());
  // sender already a member ⇒ no duplicate
  assert.equal(a.visibleTo.filter((p) => p === ALICE).length, 1);
});

test('stamped message: every member can view it; a non-member (agent or human) cannot', () => {
  const c = priv([ALICE, BOB, CFO_AGENT]);
  const msg = stamped(c, ALICE);
  assert.equal(canViewMessage(ALICE, msg), true);
  assert.equal(canViewMessage(BOB, msg), true);
  assert.equal(canViewMessage(CFO_AGENT, msg), true, 'an explicitly-added agent member sees it');
  assert.equal(canViewMessage(MALLORY, msg), false, 'non-member human: agent read seam + fan-out blocked');
  assert.equal(canViewMessage('agent-rogue', msg), false, 'non-member agent reading raw NATS: blocked');
  assert.equal(canViewMessage(undefined, msg), false);
});

test('author always sees its own message (member set includes the sender at stamp time)', () => {
  const c = priv([ALICE, BOB]);
  assert.equal(canViewMessage(BOB, stamped(c, BOB)), true);
});

// ── Composed semantics: post-join-only history ────────────────────────────────────────────────────

test('POST-JOIN ONLY: a later-added member sees post-join rows but NOT pre-join history', () => {
  const before = priv([ALICE, BOB]);            // Carol not yet a member
  const preJoin = stamped(before, ALICE);        // stamped with {ALICE,BOB}
  const after = priv([ALICE, BOB, CAROL]);       // Carol added
  const postJoin = stamped(after, ALICE);        // stamped with {ALICE,BOB,CAROL}

  assert.equal(canViewMessage(CAROL, preJoin), false, 'pre-join row is omitted for the new member');
  assert.equal(canViewMessage(CAROL, postJoin), true, 'post-join row is visible');
  // Existing members are unaffected by Carol joining.
  assert.equal(canViewMessage(ALICE, preJoin), true);
});

// ── Composed semantics: hard-revoke needs BOTH layers ──────────────────────────────────────────────

test('HARD-REVOKE: the stamp ALONE cannot lock out a removed member — the channel fence does', () => {
  const beforeRemoval = priv([ALICE, BOB]);
  const oldRow = stamped(beforeRemoval, ALICE);  // BOB is in this row's visibleTo forever (immutable)
  const afterRemoval = priv([ALICE]);            // BOB removed

  // The per-message audience is immutable, so canViewMessage STILL passes for Bob on the old row —
  // proving the stamp alone is insufficient for revocation.
  assert.equal(canViewMessage(BOB, oldRow), true, 'old row still lists Bob (immutable audience)');
  // The channel fence is what actually revokes: Bob can no longer resolve the channel at all, so he
  // reaches NO row of its history (host read seams return 404 / omit).
  assert.equal(canViewChannel(afterRemoval, BOB), false, 'channel fence hard-revokes ALL history');
  // And a still-present member is unaffected.
  assert.equal(canViewChannel(afterRemoval, ALICE), true);
});

// ── getChannelHistory composition: private = OMIT (not placeholder), system rows pass ──────────────

test('private history filter: members keep their rows, non-recipients are OMITTED, system rows stay', () => {
  const c = priv([ALICE, BOB]);
  const sys: ChannelMessage = { kind: 'system', id: 's1', channelId: c.id, timestamp: 't', event: 'member_added', actorId: ALICE };
  const mine = stamped(c, ALICE);
  const preJoinForCarol = mine; // Carol is not in {ALICE,BOB}
  const rows: ChannelMessage[] = [sys, mine, preJoinForCarol];

  // The exact predicate getChannelHistory applies for a private channel (viewer = Carol, a non-recipient).
  const visibleForCarol = rows.filter((r) => isSystemMessage(r) || canViewMessage(CAROL, r));
  assert.equal(visibleForCarol.length, 1, 'only the system row survives for a pre-join viewer');
  assert.equal(isSystemMessage(visibleForCarol[0]), true);

  // For a member (Bob) the chat rows survive too.
  const visibleForBob = rows.filter((r) => isSystemMessage(r) || canViewMessage(BOB, r));
  assert.equal(visibleForBob.length, 3);
});

// ── Open-channel regression: nothing changes for non-private channels ──────────────────────────────

test('OPEN channel: an un-stamped (channel-wide) message is visible to everyone — unchanged', () => {
  const plain: ChannelMessage = { kind: 'chat', id: 'm', channelId: 'grp.general', from: ALICE, mentions: [], content: 'hi all', timestamp: 't' };
  assert.equal(canViewMessage(MALLORY, plain), true);
  assert.equal(canViewChannel(open([ALICE]), MALLORY), true);
});
