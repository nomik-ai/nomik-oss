#!/usr/bin/env tsx
// Layer A — test:operating-principles-oracle. ORACLE-AS-ORACLE D-WARD-1+2:
// every agent's system prompt + interactive CLAUDE.md renders OPERATING_PRINCIPLES,
// which MUST carry the "ask_oracle BEFORE inventing options" reflex. This locks the
// load-bearing line in place against drift — the regression mode this guards is
// "fleet reverts to prose option menus when uncertain about capability".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPERATING_PRINCIPLES } from '../src/persona';

test('operating-principles: contains the NOMIK-IS-ORACLE reflex (D-WARD-1)', () => {
  assert.ok(OPERATING_PRINCIPLES.includes('NOMIK IS THE PLATFORM ORACLE'),
    'OPERATING_PRINCIPLES must declare Nomik as the platform oracle');
});

test('operating-principles: names query_oracle as the discovery primitive (D-WARD-2)', () => {
  assert.ok(OPERATING_PRINCIPLES.includes('query_oracle'),
    'OPERATING_PRINCIPLES must surface query_oracle as the call-target');
  assert.ok(OPERATING_PRINCIPLES.includes('topic'),
    'OPERATING_PRINCIPLES must mention the `topic` field so agents pass it');
});

test('operating-principles: blocks fleet from calling platform-admin tools (D-WARD-5)', () => {
  assert.ok(OPERATING_PRINCIPLES.includes('NEVER call `connector_suggest`'),
    'OPERATING_PRINCIPLES must forbid fleet from calling connector_suggest directly');
});

test('operating-principles: zero dotted MCP tool names (model dispatches sanitized)', () => {
  // asTools.ts:195 sanitizes dot→underscore before tool-list emission. A dotted
  // name in the model's prompt primes it to emit invalid tool_use blocks. Phase 2
  // retired oracle.suggest_connector in favor of connector_suggest (underscored at
  // wire); legacy dotted form must not reappear.
  assert.ok(!OPERATING_PRINCIPLES.includes('oracle.suggest_connector'),
    'legacy dotted oracle.suggest_connector must not appear (renamed to connector_suggest)');
  assert.ok(!OPERATING_PRINCIPLES.includes('connector.suggest'),
    'no dotted form of connector tools — wire name is now connector_suggest (no dot)');
});
