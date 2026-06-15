#!/usr/bin/env tsx
// NDB-0 (approval KV→PG drain) — the peer-resolve AUTHORITY MATRIX.
//
// evaluatePeerResolve is the server-side replacement for the legacy in-sandbox authority
// check (mcp resolveApproval: named-approver-or-Oracle), exercised pure (no HTTP/PG — the
// gate/policy.ts pattern). The matrix locks the two security invariants:
//   - THE FLOOR NEVER RELAXES: money/destructive is human-only even when an agent is named
//     (a tightening the KV path never had).
//   - Authority = named approver (by principal id OR agent id) or the Oracle (capability
//     sentinel, never a self-reported role); requester can never resolve its own; humans
//     are pointed at the human-only /resolve route.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:peer-resolve-authority

import { test } from 'node:test';
import assert from 'node:assert';
import { evaluatePeerResolve, isOraclePrincipal } from '../../src/modules/approvals/peerResolve';
import type { ApprovalRecord } from '@nomik/platform';

function record(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'a-1',
    workspaceId: 'ws-1',
    requesterId: 'agent-req',
    action: { kind: 'adhoc', summary: 'judgment call' },
    riskCategory: 'outbound',
    gateLevel: 'approval',
    evidence: { summary: 'judgment call' },
    status: 'pending',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    audit: [],
    createdAt: new Date().toISOString(),
    backend: 'pg',
    ...overrides,
  } as ApprovalRecord;
}

const named = (id: string) => record({ intendedApproverPrincipalId: id });
const agent = (id: string, caps: string[] = [], agentId?: string) =>
  ({ type: 'agent' as const, id, capabilities: caps, ...(agentId ? { agentId } : {}) });
const ORACLE_CAP = 'member_context.update_model';

test('humans are routed to the human-only /resolve route', () => {
  const v = evaluatePeerResolve(named('agent-b'), { type: 'human', id: 'user-1' });
  assert.deepEqual(v, { allow: false, code: 'agent_only', detail: 'humans resolve via POST /approvals/:id/resolve' });
});

test('THE FLOOR: money/destructive is human-only even for the NAMED agent approver', () => {
  for (const riskCategory of ['money', 'destructive'] as const) {
    const v = evaluatePeerResolve(
      record({ riskCategory, intendedApproverPrincipalId: 'agent-b' }),
      agent('agent-b'),
    );
    assert.equal(v.allow, false, `${riskCategory} must be human-only`);
    assert.equal((v as { code: string }).code, 'floor_human_only');
    // Even the Oracle cannot cross the floor.
    const o = evaluatePeerResolve(record({ riskCategory }), agent('oracle-1', [ORACLE_CAP]));
    assert.equal(o.allow, false, `${riskCategory} must be human-only even for the Oracle`);
  }
});

test('the requester can never resolve its own gate (defense-in-depth)', () => {
  const v = evaluatePeerResolve(named('agent-req'), agent('agent-req'));
  assert.equal(v.allow, false);
  assert.equal((v as { code: string }).code, 'not_approver');
});

test('the NAMED approver may resolve — matched by principal id OR agent wire id', () => {
  assert.equal(evaluatePeerResolve(named('agent-b'), agent('agent-b')).allow, true);
  assert.equal(evaluatePeerResolve(named('wire-b'), agent('principal-b', [], 'wire-b')).allow, true);
});

test('a non-named, non-Oracle agent is refused; an unassigned gate is Oracle-only', () => {
  const other = evaluatePeerResolve(named('agent-b'), agent('agent-c'));
  assert.equal(other.allow, false);
  assert.equal((other as { code: string }).code, 'not_approver');

  const unassigned = evaluatePeerResolve(record(), agent('agent-c'));
  assert.equal(unassigned.allow, false);
  assert.match((unassigned as { detail: string }).detail, /Oracle/);
});

test('the Oracle (capability sentinel) has operator-parity on non-floor gates', () => {
  assert.equal(evaluatePeerResolve(named('agent-b'), agent('oracle-1', [ORACLE_CAP])).allow, true);
  assert.equal(evaluatePeerResolve(record(), agent('oracle-1', [ORACLE_CAP])).allow, true);
  // A self-reported role is NOT authority — only the capability sentinel is.
  assert.equal(isOraclePrincipal(agent('lead-1', ['knowledge.write'])), false);
  assert.equal(isOraclePrincipal({ type: 'human', id: 'u1' }), false);
});
