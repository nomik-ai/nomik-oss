#!/usr/bin/env tsx
// Unit tests — MentionsService.buildRoster (the roster-building seam that feeds the pure
// resolver). The pure resolver is covered by mention-resolver-test.ts with a hand-set
// `oracleId`; this file exercises the part that DERIVES oracleId from the live roster.
//
// Regression: @Nomik mentions silently pinged nobody because buildRoster matched the oracle
// by alias 'oracle', but OracleSeeder names the agent 'Nomik'. The `@nomik` reserved token
// expands via roster.oracleId, so a wrong oracleId = every @Nomik resolves to [] = the
// "Posted — but no agent was @mentioned" toast. See services/workspaces-api/.../OracleSeeder.ts.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api exec tsx --test test/mention-roster-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MentionsService } from '../src/infrastructure/messaging/MentionsService';
import type { Channel } from '../src/domain/messaging/Channel';
import type { AgentSummary } from '../src/domain/messaging/AgentMessage';

const svc = new MentionsService({
  listAgents: async () => [],
  aliasOf: (id: string) => id,
});

// A minimal channel with no members — enough to build a roster; @nomik resolves against the
// FULL workspace roster (prefetchedAgents), not channel membership.
const emptyChannel = { id: 'c-1', members: [] } as unknown as Channel;

const agent = (id: string, alias: string): AgentSummary =>
  ({ id, alias, status: 'online', autonomous: true });

test('buildRoster derives oracleId from the seeded "Nomik" alias', async () => {
  const roster = await svc.buildRoster(emptyChannel, [agent('agt-oracle', 'Nomik'), agent('agt-atlas', 'Atlas')]);
  assert.equal(roster.oracleId, 'agt-oracle');
});

test('buildRoster still derives oracleId from the role-name "Oracle" alias', async () => {
  const roster = await svc.buildRoster(emptyChannel, [agent('agt-oracle', 'Oracle'), agent('agt-atlas', 'Atlas')]);
  assert.equal(roster.oracleId, 'agt-oracle');
});

test('@Nomik resolves to the oracle (the live "Posted — but nobody pinged" repro)', async () => {
  const refs = await svc.resolveFor('@Nomik done', undefined, emptyChannel, [agent('agt-oracle', 'Nomik')]);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].id, 'agt-oracle');
  assert.equal(refs[0].kind, 'agent');
});

test('oracleId is undefined when the workspace has no Nomik/Oracle', async () => {
  const roster = await svc.buildRoster(emptyChannel, [agent('agt-atlas', 'Atlas')]);
  assert.equal(roster.oracleId, undefined);
});
