#!/usr/bin/env -S npx tsx --test
// runtime-api external-agent fleet-gate bypass (next-UX P4 frame 22, slice A3c). Provisioning a
// session normally requires the workspace's fleet_status='active' (≥1 active LLM connector). An
// external-brain agent (engine='external') brings its OWN brain (the binding, resolved + validated by
// agents-api), so it must BYPASS that gate — else a workspace with no LLM provider could never run
// one. This locks the bypass predicate so a regression can't (a) block external agents, or (b) let a
// NORMAL specialist skip the gate. Pure, no infra.
// Usage: pnpm --filter @agentworkspace/runtime-api run test:external-fleet-gate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requiresFleetStatusGate } from '../src/application/usecases/CreateSession/CreateSessionUseCase';

test('a normal specialist (any LLM engine) MUST pass the fleet gate', () => {
  assert.equal(requiresFleetStatusGate('specialist', 'claude'), true);
  assert.equal(requiresFleetStatusGate('specialist', 'codex'), true);
  assert.equal(requiresFleetStatusGate('specialist', 'gemini'), true);
  assert.equal(requiresFleetStatusGate('specialist', undefined), true); // default lane = claude → gated
});

test('an external-brain specialist BYPASSES the fleet gate (brings its own brain)', () => {
  assert.equal(requiresFleetStatusGate('specialist', 'external'), false);
});

test('the Oracle never uses the fleet gate (it has its own quota gate)', () => {
  assert.equal(requiresFleetStatusGate('oracle', 'claude'), false);
  assert.equal(requiresFleetStatusGate('oracle', 'external'), false);
});
