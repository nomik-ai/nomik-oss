// COGNITIVE-PRIMITIVES-AUDIT ROOT-3 (third leg) / F4 / D-PERS-7 / OWASP ASI06 — persona-PATCH
// cross-agent authority. A specialist agent's AGENT_API_TOKEN is a workspace member by construction,
// so member-gating alone let ANY agent PATCH a peer's identity and fire its hot-reload (the
// cross-agent-hijack vector). The server is authoritative: an AGENT may edit only its OWN persona
// unless it is the Oracle; humans keep member-gated access.
//
// This locks the pure predicate `agentMayEditPersona` that the PATCH route calls
// (agentRuntimeRoutes.ts). No DB, no HTTP — the decision is the whole risk surface.
// Run: tsx --test test/persona-patch-authz-test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentMayEditPersona } from '../src/presentation/routes/agentRuntimeRoutes.ts';

const WS = '00000000-0000-0000-0000-0000000000ws';
const AGENT_A = '00000000-0000-0000-0000-00000000000a';
const AGENT_B = '00000000-0000-0000-0000-00000000000b';
const ORACLE_CAP = 'member_context.update_model'; // one of ORACLE_ONLY_CAPABILITIES

const agent = (agentId: string, capabilities: string[] = []) =>
  ({ id: 'p-' + agentId, type: 'agent', workspaceId: WS, agentId, capabilities } as any);
const human = () => ({ id: 'p-human', type: 'human', userId: 'user-1' } as any);

test('agent editing its OWN persona is allowed', () => {
  assert.equal(agentMayEditPersona(agent(AGENT_A), AGENT_A, AGENT_A), true);
});

test('agent editing a PEER persona is DENIED (the cross-agent-hijack lock)', () => {
  assert.equal(agentMayEditPersona(agent(AGENT_A), AGENT_A, AGENT_B), false);
});

test('ORACLE agent may edit a PEER persona (curation surface)', () => {
  assert.equal(agentMayEditPersona(agent(AGENT_A, [ORACLE_CAP]), AGENT_A, AGENT_B), true);
});

test('a human actor may edit any persona (member-gated upstream)', () => {
  assert.equal(agentMayEditPersona(human(), undefined, AGENT_B), true);
});

test('null/undefined actor is treated as non-agent (member gate decides upstream)', () => {
  assert.equal(agentMayEditPersona(null as any, undefined, AGENT_B), true);
  assert.equal(agentMayEditPersona(undefined as any, undefined, AGENT_B), true);
});

test('agent with NO resolvable callerAgentId cannot match a target (denied unless Oracle)', () => {
  assert.equal(agentMayEditPersona(agent(AGENT_A), undefined, AGENT_A), false);
  assert.equal(agentMayEditPersona(agent(AGENT_A, [ORACLE_CAP]), undefined, AGENT_A), true);
});
