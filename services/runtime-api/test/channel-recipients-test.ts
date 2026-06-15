#!/usr/bin/env tsx
// COST GUARANTEE (no-pile-on) + LEAD REACHABILITY — resolveChannelRecipients: the channel-post routing
// decision.
//
// This is the WIRING half of the fix (ambient-responder-test.ts covers the SELECTION half): proves
// postToChannel's recipient resolution narrows an un-addressed multi-agent #general post to exactly
// ONE responder, preserves directed-mention delivery + the explicit responder:'all' war-room broadcast,
// AND reaches a STANDBY lead for an un-addressed post (the agents-v2-build review stall: a teammate's
// review with no @mention left the resting lead un-woken → the collaboration hung). The function is pure
// + dependency-injected, so this runs with no NATS/Docker — a permanent regression guard, image-independent.
// Reproduces the routing fix for the 2026-06-13 prod pile-on + the 2026-06-14 standby-lead stall.
// See CR-undirected-ambient-narrows-to-lead + CR-ambient-lead-wakes-resting.
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/channel-recipients-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChannelRecipients } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';

const globalLead: any = { id: 'global', kind: 'global', policy: { trigger: 'all', responder: 'lead', maxFanout: 25 } };
const globalAll: any = { id: 'global', kind: 'global', policy: { trigger: 'all', responder: 'all', maxFanout: 25 } };
const globalUnset: any = { id: 'global', kind: 'global', policy: { trigger: 'all', maxFanout: 25 } }; // responder unset
const groupLead: any = { id: 'grp.build', kind: 'group', policy: { trigger: 'all', responder: 'lead', maxFanout: 25 } };
const mentionCh: any = { id: 'grp.x', kind: 'group', policy: { trigger: 'mention', maxFanout: 25 } };

const base = { content: 'catch up on my inbox', from: 'hum-op', wsId: 'ws1', isResting: () => false, wake: () => {} };
const NEVER = async () => { throw new Error('ambientResponder must NOT be called here'); };

test('un-addressed multi-agent #general (responder:lead) → exactly ONE (the prod pile-on, fixed)', async () => {
  let candidates: string[] = [];
  const r = await resolveChannelRecipients({
    ...base, channel: globalLead, mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b', 'c']), live: new Set(['a', 'b', 'c']),
    ambientResponder: async (_ch, _c, _f, cand) => { candidates = cand; return cand[0]; },
  });
  assert.equal(r.recipients.length, 1);            // one responder, not three
  assert.deepEqual(candidates, ['a', 'b', 'c']); // all three were vetted candidates (human sender not a member)
  assert.equal(r.wakeAuthorized, true);          // the single accountable responder is authorized to wake
});

test('un-addressed · responder UNSET also takes the cost-guarantee branch (default = lead-first)', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: globalUnset, mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b']), live: new Set(['a', 'b']),
    ambientResponder: async (_ch, _c, _f, cand) => cand[0],
  });
  assert.equal(r.recipients.length, 1);
  assert.equal(r.wakeAuthorized, true);
});

test('EXPLICIT responder:all → every live, non-resting member (deliberate war room), no durable wake', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: globalAll, mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b', 'c']), live: new Set(['a', 'b', 'c']),
    ambientResponder: NEVER, // war-room broadcast must NOT narrow
  });
  assert.deepEqual([...r.recipients].sort(), ['a', 'b', 'c']);
  assert.equal(r.wakeAuthorized, false); // war-room recipients are awake-only by construction
});

test('responder:all does NOT wake resting members (standby opts out of fan-out — the S3 guarantee)', async () => {
  const woke: string[] = [];
  const r = await resolveChannelRecipients({
    ...base, channel: globalAll, mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b', 'c']), live: new Set(['a', 'b', 'c']),
    isResting: (_ws, id) => id === 'c', wake: (id) => woke.push(id),
    ambientResponder: NEVER,
  });
  assert.deepEqual([...r.recipients].sort(), ['a', 'b']); // resting 'c' dropped from the fan-out
  assert.deepEqual(woke, []);                              // and never woken — that's the whole point
});

test('directed @mention → exactly the addressed live agent; a resting addressee is woken', async () => {
  const woke: string[] = [];
  const r = await resolveChannelRecipients({
    ...base, channel: globalLead, mentionedAgentIds: ['b'],
    memberAgentIds: new Set(['a', 'b', 'c']), live: new Set(['a', 'b', 'c']),
    isResting: (_ws, id) => id === 'b', wake: (id) => woke.push(id),
    ambientResponder: NEVER, // a mention short-circuits the ambient branch
  });
  assert.deepEqual(r.recipients, ['b']);
  assert.deepEqual(woke, ['b']);       // direct address wakes a resting addressee
  assert.equal(r.wakeAuthorized, true);
});

test('@all broadcast (expands to N mentions upstream) lands as N named recipients', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: globalLead, mentionedAgentIds: ['a', 'b', 'c'],
    memberAgentIds: new Set(['a', 'b', 'c']), live: new Set(['a', 'b', 'c']),
    ambientResponder: NEVER,
  });
  assert.deepEqual([...r.recipients].sort(), ['a', 'b', 'c']); // deliberate broadcast reaches everyone
});

test('REACHABILITY: a STANDBY lead IS an ambient candidate and gets woken (the agents-v2-build stall, fixed)', async () => {
  // The incident: Lin (agent member) posts a review with NO @mention; Nomik (the lead) had slipped to
  // standby after its last turn. Old behavior filtered resting agents out of the candidate set → the only
  // live non-resting candidate was the sender → nobody woke → the handoff hung. Now the resting lead is a
  // candidate, is selected, and is woken (+ wakeAuthorized for the durable envelope).
  let candidates: string[] = [];
  const woke: string[] = [];
  const r = await resolveChannelRecipients({
    ...base, channel: groupLead, from: 'lin', content: 'arch review — sign off before I build?',
    mentionedAgentIds: [],
    memberAgentIds: new Set(['nomik', 'lin']), live: new Set(['nomik', 'lin']),
    isResting: (_ws, id) => id === 'nomik',           // lead is in standby
    wake: (id) => woke.push(id),
    ambientResponder: async (_ch, _c, _f, cand) => { candidates = cand; return cand[0]; },
  });
  assert.deepEqual(candidates, ['nomik']);   // resting lead included; sender 'lin' excluded
  assert.deepEqual(r.recipients, ['nomik']); // the lead responds
  assert.deepEqual(woke, ['nomik']);         // and is woken from standby
  assert.equal(r.wakeAuthorized, true);      // durable wake rides the envelope, not just the racy control msg
});

test('the SENDER is never the ambient responder (no self-reply)', async () => {
  let candidates: string[] = [];
  const r = await resolveChannelRecipients({
    ...base, channel: groupLead, from: 'a', mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b']), live: new Set(['a', 'b']),
    ambientResponder: async (_ch, _c, _f, cand) => { candidates = cand; return cand[0]; },
  });
  assert.deepEqual(candidates, ['b']);   // sender 'a' excluded from candidates
  assert.deepEqual(r.recipients, ['b']); // someone OTHER than the sender answers
});

test('only the addressed agent counts even if offline-mentioned ones are filtered', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: globalLead, mentionedAgentIds: ['x', 'b'], // x not live
    memberAgentIds: new Set(['a', 'b']), live: new Set(['a', 'b']),
    ambientResponder: NEVER,
  });
  assert.deepEqual(r.recipients, ['b']); // offline mention dropped, addressed live one kept
});

test('mention-only channel, no mention → nobody (directed-only, never ambient)', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: mentionCh, mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b']), live: new Set(['a', 'b']),
    ambientResponder: NEVER,
  });
  assert.deepEqual(r.recipients, []);
  assert.equal(r.wakeAuthorized, false);
});

test('un-addressed but the sender is the only live member → nobody (no self-reply, never throws)', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: groupLead, from: 'a', mentionedAgentIds: [],
    memberAgentIds: new Set(['a', 'b']), live: new Set(['a']), // only the sender is up
    ambientResponder: async (_ch, _c, _f, cand) => cand[0], // candidates is empty → returns undefined
  });
  assert.deepEqual(r.recipients, []); // sender excluded, no one else live → nobody (SOP sweeper / next wake handles it)
  assert.equal(r.wakeAuthorized, false);
});

test('no live candidates → empty, never throws', async () => {
  const r = await resolveChannelRecipients({
    ...base, channel: globalLead, mentionedAgentIds: [],
    memberAgentIds: new Set(), live: new Set(),
    ambientResponder: async () => undefined,
  });
  assert.deepEqual(r.recipients, []);
  assert.equal(r.wakeAuthorized, false);
});
