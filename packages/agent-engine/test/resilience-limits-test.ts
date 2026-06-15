#!/usr/bin/env tsx
// Layer A — operating-limits prompt (D-HEAL-11). Guards against the prompt drifting from the real
// runtime constants: the agent can only adapt to limits it's actually told, with correct numbers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderOperatingLimits } from '../src/resilience/limits';
import { DEFAULT_MAX_OUTPUT, MAX_OUTPUT_CAP } from '../src/resilience/truncation';

test('limits block states the live output cap + escalation ceiling', () => {
  const block = renderOperatingLimits();
  assert.match(block, new RegExp(String(DEFAULT_MAX_OUTPUT))); // 16384
  assert.match(block, new RegExp(String(MAX_OUTPUT_CAP)));     // 32768
});

test('limits block reflects the configured turn budget (env-driven)', () => {
  const prev = process.env.WORKER_MAX_TURNS;
  process.env.WORKER_MAX_TURNS = '77';
  try {
    assert.match(renderOperatingLimits(), /77 tool-loops/);
  } finally {
    if (prev === undefined) delete process.env.WORKER_MAX_TURNS; else process.env.WORKER_MAX_TURNS = prev;
  }
});

test('limits block covers context, files, pacing, and tool-failure guidance', () => {
  const block = renderOperatingLimits();
  assert.match(block, /Operating limits/);
  assert.match(block, /Context/);
  assert.match(block, /MB/);          // file caps
  assert.match(block, /rate-limited/);
  assert.match(block, /tool keeps failing/);
});
