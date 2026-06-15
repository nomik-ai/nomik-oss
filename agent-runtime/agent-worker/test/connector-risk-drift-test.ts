#!/usr/bin/env tsx
// Drift guard — the connector→risk map exists in TWO places that live in
// different package worlds and cannot share a module:
//   - @nomik/platform/gate/connectorRisk.ts   (backend: dispatcher risk.ts)
//   - agent-runtime/shared/connectorRisk.ts    (in-container MCP server)
// The MCP server is intentionally dependency-light (no @nomik/platform), so the
// map is mirrored rather than imported. This test fails the moment the two drift,
// so a Stripe action can never be labelled 'money' in one world and 'outbound' in
// the other. agent-worker is the only agent-runtime package that can see both.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Require both CANONICAL SOURCE files directly (relative) — connectorRisk.ts has
// only a type-only import, so it loads with no heavy deps, and we compare the
// real sources rather than a built artifact.
const { CONNECTOR_RISK: PLATFORM } = require('../../../packages/platform/src/gate/connectorRisk.ts') as {
  CONNECTOR_RISK: Record<string, string>;
};
const { CONNECTOR_RISK: SHARED } = require('../../shared/connectorRisk.ts') as {
  CONNECTOR_RISK: Record<string, string>;
};

test('connector-risk: shared mirror is identical to the @nomik/platform canonical', () => {
  assert.deepEqual(
    SHARED,
    PLATFORM,
    'agent-runtime/shared/connectorRisk.ts drifted from @nomik/platform/gate/connectorRisk.ts — update BOTH',
  );
});
