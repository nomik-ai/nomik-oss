#!/usr/bin/env tsx
// 🟡 CHANNEL-MEMBERSHIP regression gate — an AGENT-created channel MUST include the
// workspace's human members.
//
// THE BUG THIS PINS (operator-reported, 2026-06-08): the user pasted a recipe brief;
// Nomik (correctly) spun up a focused project channel to keep #general clean — but the
// OPERATOR WAS NOT A MEMBER, so the channel never appeared in their sidebar and they never
// saw the plan / connect cards. From the global view it looked like Nomik "just stopped".
//
// ROOT CAUSE: channelctl runs operatorContext as the AGENT (principalId = the agent id;
// "Background loop — no human operator"), so createGroup's `requireOperator().principalId`
// is the agent. composeMembers([agent], [agent, ...agentMemberIds]) → a channel with ZERO
// humans. The existing group-create HTTP test never caught it because it creates as a HUMAN
// (admin token), where the creator is trivially a member.
//
// THE FIX (ChannelService.createGroup): a human-created channel seeds on the creator; an
// agent-created channel inherits the workspace's humans from #general (workspaceHumanIds()).
//
// Pure unit test — stubs the store + deps, runs createGroup inside operatorContext as an
// agent. No NATS, no HTTP.
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:agent-channel-humans

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelService } from '../src/infrastructure/messaging/ChannelService';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';

const WS = 'ws-membership-test';
const HUMAN = 'human-operator-1';
const AGENT = 'agent-nomik-1';
const GLOBAL_ID = 'global';

// A persisted #general record carrying the workspace's human (+ the agent). This is the
// source workspaceHumanIds() reads to seed agent-created channels.
const generalRecord = {
  id: GLOBAL_ID, kind: 'global', title: 'general', workspaceId: WS,
  members: [{ id: HUMAN, kind: 'human' }, { id: AGENT, kind: 'agent' }],
  policy: { trigger: 'all', responder: 'all' }, createdAt: new Date(0).toISOString(), createdBy: HUMAN,
};

function makeService() {
  const upserts = [];
  const store = {
    getGroup: async (_ws, cid) => (cid === GLOBAL_ID ? structuredClone(generalRecord) : null),
    upsertGroup: async (_ws, ch) => { upserts.push(ch); },
  };
  const deps = {
    wsId: () => WS,
    isHuman: (id) => typeof id === 'string' && id.startsWith('human-'),
    listAgents: async () => [{ id: AGENT, alias: 'nomik', status: 'online' }],
    aliasOf: (id) => (id === AGENT ? 'nomik' : id),
    publishSystem: async () => {},
    notifyBoard: async () => {},
  };
  // Mock workspace NATS pool — captures every publish so the channel-invite notification
  // (publishChannelInvite → `channel.member_added.<ws>`) can be asserted. `sc.encode` is a
  // pass-through so `published[].data` is the raw JSON string.
  const published = [];
  const pool = {
    get: async () => ({
      connection: () => ({ publish: (subject, data) => { published.push({ subject, data: String(data) }); } }),
      sc: { encode: (s) => s },
    }),
  };
  // roster / conversations are unused by createGroup. Cast through unknown for the unused ctor slots.
  const svc = new ChannelService(pool, store, undefined, undefined, deps);
  return { svc, upserts, published };
}

const asAgent = (fn) => operatorContext.run({ principalId: AGENT, principalName: AGENT, workspaceId: WS }, fn);
const asHuman = (fn) => operatorContext.run({ principalId: HUMAN, principalName: HUMAN, workspaceId: WS }, fn);

test('AGENT-created channel includes the workspace human (the bug)', async () => {
  const { svc } = makeService();
  const channel = await asAgent(() => svc.createGroup({ title: 'unpaid-invoice-dunning', memberIds: [] }, AGENT));

  const humans = channel.members.filter((m) => m.kind === 'human').map((m) => m.id);
  assert.ok(
    humans.includes(HUMAN),
    `agent-created channel MUST include the workspace human ${HUMAN} (so the operator sees the project channel) — members were ${JSON.stringify(channel.members)}`,
  );
  const agents = channel.members.filter((m) => m.kind === 'agent').map((m) => m.id);
  assert.ok(agents.includes(AGENT), 'the creating agent is still a member');
});

test('HUMAN-created channel still seeds on the creating human (no regression)', async () => {
  const { svc } = makeService();
  const channel = await asHuman(() => svc.createGroup({ title: 'my-channel', memberIds: [AGENT] }, HUMAN));
  const humans = channel.members.filter((m) => m.kind === 'human').map((m) => m.id);
  assert.ok(humans.includes(HUMAN), 'human creator is a member');
});

test('AGENT-created channel fires a channel-invite notification (so the operator is told)', async () => {
  const { svc, published } = makeService();
  const channel = await asAgent(() => svc.createGroup({ title: 'goals-and-objectives', memberIds: [] }, AGENT));

  const invite = published.find((p) => p.subject === `channel.member_added.${WS}`);
  assert.ok(invite, `expected a channel.member_added.${WS} publish — got ${JSON.stringify(published.map((p) => p.subject))}`);
  const env = JSON.parse(invite.data);
  assert.equal(env.type, 'channel.member_added');
  // class != routine AND needs_judgment=true → the notifications classifier persists it, and
  // class='mention' is what makes the operator toast + Open click-through fire.
  assert.equal(env.class, 'mention');
  assert.equal(env.needs_judgment, true);
  assert.equal(env.payload.channelId, channel.id);
  assert.equal(env.payload.channelTitle, 'goals-and-objectives');
  assert.equal(env.payload.addedByDisplayName, 'nomik');
});

test('HUMAN-created channel does NOT fire a channel-invite (the creator added themselves)', async () => {
  const { svc, published } = makeService();
  await asHuman(() => svc.createGroup({ title: 'my-channel', memberIds: [AGENT] }, HUMAN));
  assert.equal(
    published.filter((p) => p.subject.startsWith('channel.member_added.')).length,
    0,
    'a human-created channel is the creator’s own act — no self-invite notification',
  );
});

test('agent-created channel with extra agent members keeps humans AND agents', async () => {
  const { svc } = makeService();
  const channel = await asAgent(() => svc.createGroup({ title: 'squad-room', memberIds: [AGENT] }, AGENT));
  const kinds = new Set(channel.members.map((m) => m.kind));
  assert.ok(kinds.has('human') && kinds.has('agent'), `must contain both humans and agents — got ${JSON.stringify(channel.members)}`);
  // No duplicate ids.
  const ids = channel.members.map((m) => m.id);
  assert.equal(ids.length, new Set(ids).size, 'no duplicate members');
});
