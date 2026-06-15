#!/usr/bin/env -S npx tsx --test
// runtime-api fleet-management authority gate (DEEP-AUDIT-2026-06-15 §1.1 P0). The Oracle
// fleet-management belt (control/lifecycle/standby/wake/profile/delete on /api/sandbox/agents/:id)
// used to enforce Oracle-only authority ONLY in mcp-agent-server's in-sandbox isOracle() check —
// a client-side gate, not a server boundary. A specialist agent's AGENT_API_TOKEN is a workspace
// member, so it could call these routes directly and stop / rename / irreversibly DELETE any PEER
// (full fleet takedown by a prompt-injected agent). This locks the server-side predicate so a
// regression can't (a) block humans/the Oracle, or (b) let a specialist manage a peer. Pure, no infra.
// Usage: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/fleet-authority-test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayManageFleetAgent, isOracleAgent } from '../src/presentation/guards/fleetAuthority';
import type { AuthzRequest } from '@nomik/platform';

type Principal = NonNullable<AuthzRequest['principal']>;

const ORACLE_CAPS = ['member_context.update_model', 'member_context.assemble_starter', 'member_context.nudge'];

const human: Principal = { id: 'u1', type: 'human', userId: 'u1' };
const oracle: Principal = { id: 'p-oracle', type: 'agent', workspaceId: 'ws1', agentId: 'a-oracle', capabilities: ORACLE_CAPS };
const specialist: Principal = { id: 'p-spec', type: 'agent', workspaceId: 'ws1', agentId: 'a-spec', capabilities: ['knowledge.search'] };
const specialistNoCaps: Principal = { id: 'p-spec2', type: 'agent', workspaceId: 'ws1', agentId: 'a-spec2', capabilities: [] };

test('isOracleAgent: only an agent carrying an Oracle-only capability is the Oracle', () => {
  assert.equal(isOracleAgent(oracle), true);
  assert.equal(isOracleAgent(specialist), false);
  assert.equal(isOracleAgent(specialistNoCaps), false);
  assert.equal(isOracleAgent(human), false); // a human is never "the Oracle agent"
  assert.equal(isOracleAgent(undefined), false);
});

test('a human operator may manage any agent (member-gated upstream)', () => {
  assert.equal(mayManageFleetAgent(human, undefined, 'a-spec'), true);
  assert.equal(mayManageFleetAgent(human, undefined, 'a-oracle'), true);
});

test('the Oracle may manage any peer in its workspace', () => {
  assert.equal(mayManageFleetAgent(oracle, 'a-oracle', 'a-spec'), true);
  assert.equal(mayManageFleetAgent(oracle, 'a-oracle', 'a-other'), true);
});

test('a specialist agent may NOT manage a peer (the fleet-takedown vector)', () => {
  assert.equal(mayManageFleetAgent(specialist, 'a-spec', 'a-oracle'), false); // can't delete the Oracle
  assert.equal(mayManageFleetAgent(specialist, 'a-spec', 'a-peer'), false);
  assert.equal(mayManageFleetAgent(specialistNoCaps, 'a-spec2', 'a-peer'), false);
});

test('a specialist agent may manage only ITSELF', () => {
  assert.equal(mayManageFleetAgent(specialist, 'a-spec', 'a-spec'), true);
});

test('a specialist with no resolvable caller-agent-id is denied (fail-closed, cannot prove self)', () => {
  assert.equal(mayManageFleetAgent(specialist, undefined, 'a-spec'), false);
});

test('a missing principal is denied (fail-closed; requireRole guarantees one upstream)', () => {
  assert.equal(mayManageFleetAgent(undefined, 'x', 'a-spec'), false);
});
