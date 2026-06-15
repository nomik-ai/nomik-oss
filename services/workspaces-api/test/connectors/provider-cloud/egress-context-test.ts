#!/usr/bin/env tsx
// Unit test — per-workspace real-egress gating (PROVIDER_CLOUD_REAL_WORKSPACES).
// Locks the decision the interceptor reads per request: only a workspace opted into the
// allowlist AND bound into the egress ALS resolves as "real" (→ the interceptor declines the
// mock and lets egress hit the real provider). Everything else stays fail-closed to the mock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRealWorkspace, currentWorkspaceIsReal, runWithEgressWorkspace } from '../../../src/modules/connectors/provider-cloud/egressContext';

const REAL = 'c244c6f7-05f5-4682-a27d-0f0666a83c76';
const OTHER = '11111111-1111-1111-1111-111111111111';

function withEnv(val: string | undefined, fn: () => void) {
  const prev = process.env.PROVIDER_CLOUD_REAL_WORKSPACES;
  if (val === undefined) delete process.env.PROVIDER_CLOUD_REAL_WORKSPACES;
  else process.env.PROVIDER_CLOUD_REAL_WORKSPACES = val;
  try { fn(); } finally {
    if (prev === undefined) delete process.env.PROVIDER_CLOUD_REAL_WORKSPACES;
    else process.env.PROVIDER_CLOUD_REAL_WORKSPACES = prev;
  }
}

test('isRealWorkspace: empty allowlist ⇒ nothing is real (byte-identical-to-today default)', () => {
  withEnv(undefined, () => {
    assert.equal(isRealWorkspace(REAL), false);
    assert.equal(isRealWorkspace(OTHER), false);
    assert.equal(isRealWorkspace(undefined), false);
  });
  withEnv('', () => assert.equal(isRealWorkspace(REAL), false));
});

test('isRealWorkspace: only listed workspaces are real (comma-list, trimmed)', () => {
  withEnv(`${REAL}, someother`, () => {
    assert.equal(isRealWorkspace(REAL), true);
    assert.equal(isRealWorkspace(OTHER), false);
    assert.equal(isRealWorkspace(''), false);
    assert.equal(isRealWorkspace(undefined), false);
  });
});

test('currentWorkspaceIsReal: reflects the ALS-bound workspace; fail-closed when unbound', () => {
  withEnv(REAL, () => {
    // No ambient workspace ⇒ false (the mock stays in control — e.g. background/no-request egress).
    assert.equal(currentWorkspaceIsReal(), false);
    // Bound to the real workspace ⇒ true (interceptor will decline the mock → real egress).
    runWithEgressWorkspace(REAL, () => assert.equal(currentWorkspaceIsReal(), true));
    // Bound to a NON-listed workspace ⇒ false (stays mocked) — tenant isolation of the carve-out.
    runWithEgressWorkspace(OTHER, () => assert.equal(currentWorkspaceIsReal(), false));
    // Back outside the run ⇒ false again.
    assert.equal(currentWorkspaceIsReal(), false);
  });
});

test('currentWorkspaceIsReal: a bound workspace is NOT real when the allowlist is empty', () => {
  withEnv('', () => runWithEgressWorkspace(REAL, () => assert.equal(currentWorkspaceIsReal(), false)));
});
