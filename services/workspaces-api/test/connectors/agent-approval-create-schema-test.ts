#!/usr/bin/env tsx
// NDB-0 (approval KV→PG drain) — the agent-raised approval create CONTRACT.
//
// POST /v1/workspaces/:workspaceId/approvals validates its body with the exported
// AGENT_APPROVAL_CREATE_BODY (exercised here directly — the CORS_OPTIONS pattern, so the
// gate tests the EXACT schema the route mounts). Three security-bearing contracts:
//   1. Server-derivation — workspaceId / requesterId / backend are omitted + strict, so a
//      body trying to inject any of them is rejected (an agent cannot raise an approval
//      as another principal or into another workspace, and cannot spoof the backend tag).
//   2. Kind restriction — server-execute kinds (connector.action, records.action) are
//      rejected: the platform mints those at the gated dispatch; accepting them here would
//      let an agent stage an arbitrary replayable action the platform executes on approve.
//   3. The agent-mintable kinds (adhoc, agent.hire incl. hire decoration, workflow.activate)
//      parse cleanly.
// Storage mechanics (create→pending, idempotency, resolve) are gated by test:approval-lifecycle.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:agent-approval-create-schema

import { test } from 'node:test';
import assert from 'node:assert';
import { AGENT_APPROVAL_CREATE_BODY } from '../../src/modules/connectors/ConnectorsController';

const base = {
  riskCategory: 'org',
  gateLevel: 'approval',
  evidence: { summary: 'Add a Fullstack Dev to the squad' },
  expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
};

test('accepts the agent-mintable kinds (adhoc / agent.hire+decoration / workflow.activate)', () => {
  const adhoc = AGENT_APPROVAL_CREATE_BODY.safeParse({
    ...base,
    action: { kind: 'adhoc', summary: 'Wipe the staging dataset?' },
  });
  assert.equal(adhoc.success, true, JSON.stringify(adhoc.success ? null : adhoc.error.issues));

  const hire = AGENT_APPROVAL_CREATE_BODY.safeParse({
    ...base,
    action: { kind: 'agent.hire', summary: 'Hire: Fullstack Dev' },
    hire: { role: 'Fullstack Dev', expertise: ['react', 'node'] },
    idempotencyKey: 'hire-fullstack-1',
  });
  assert.equal(hire.success, true, JSON.stringify(hire.success ? null : hire.error.issues));

  const wf = AGENT_APPROVAL_CREATE_BODY.safeParse({
    ...base,
    riskCategory: 'release',
    action: { kind: 'workflow.activate', summary: 'Activate weekly-revenue-check v3' },
  });
  assert.equal(wf.success, true, JSON.stringify(wf.success ? null : wf.error.issues));
});

test('REJECTS server-execute kinds — an agent cannot stage a replayable platform action', () => {
  for (const kind of ['connector.action', 'records.action'] as const) {
    const r = AGENT_APPROVAL_CREATE_BODY.safeParse({
      ...base,
      riskCategory: 'money',
      action: { kind, connectorKind: 'stripe', actionName: 'api', input: { amount: 40000 }, summary: 'pay' },
    });
    assert.equal(r.success, false, `${kind} must be rejected`);
    if (!r.success) {
      assert.ok(
        r.error.issues.some((i) => i.path.join('.') === 'action.kind'),
        `rejection must point at action.kind (got ${JSON.stringify(r.error.issues.map((i) => i.path))})`,
      );
    }
  }
});

test('REJECTS body-injected server-derived fields (workspaceId / requesterId / backend)', () => {
  for (const [field, value] of [
    ['workspaceId', '4f6c5fd0-0000-4000-8000-000000000000'],
    ['requesterId', 'someone-else'],
    ['backend', 'kv'],
  ] as const) {
    const r = AGENT_APPROVAL_CREATE_BODY.safeParse({
      ...base,
      action: { kind: 'adhoc', summary: 'x' },
      [field]: value,
    });
    assert.equal(r.success, false, `body-injected ${field} must be rejected (server-derived)`);
  }
});

test('still enforces the canonical required fields (evidence/expiresAt/risk/gate)', () => {
  const r = AGENT_APPROVAL_CREATE_BODY.safeParse({ action: { kind: 'adhoc', summary: 'x' } });
  assert.equal(r.success, false, 'missing required canonical fields must fail');
});
