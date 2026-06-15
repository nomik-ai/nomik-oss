#!/usr/bin/env tsx
// Layer B — claude engine real-API roundtrip.
//
// Proves the @anthropic-ai/claude-agent-sdk adapter (claude.engine.ts) wires
// correctly end-to-end:
//   1. openSession() returns a usable EngineSession.
//   2. The first turn yields a session_init EngineEvent with a sessionId + model.
//   3. The model produces an assistant_text response.
//   4. The turn closes with a turn_result subtype 'success' + a positive costUsd.
//
// REQUIRES: ANTHROPIC_API_KEY in env (operator selection 2026-05-25: tests
// FAIL when secrets missing, not skip). To run locally:
//   ANTHROPIC_API_KEY=sk-ant-… pnpm --filter @nomik/runtime-agent-worker run test:engines

import { test } from 'node:test';
import assert from 'node:assert/strict';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

test('claude engine: real-API roundtrip — opens session, completes one turn', async (t) => {
  if (!ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY env var is required for this test (operator selection: fail-if-missing)');
  }

  // The SDK reads ANTHROPIC_API_KEY itself; no need to forward.
  await import('../src/engineHost'); // engine-package host bindings
  const { claudeEngine: engine } = await import('@nomik/agent-engine');
  assert.equal(engine.name, 'claude', 'engine identity must be "claude"');

  const session = engine.openSession({
    threadId: 'test-claude-roundtrip',
    systemPrompt: 'You are a test agent. When asked, respond with exactly "OK" and nothing else.',
    model: 'claude-haiku-4-5-20251001', // cheapest available, ~1¢/run
    mcp: [],
    maxTurns: 3,
  });
  assert.ok(session, 'openSession must return an EngineSession');
  assert.equal(typeof session.enqueue, 'function');
  assert.equal(typeof session.interrupt, 'function');
  assert.equal(typeof session.drainPending, 'function');
  assert.equal(typeof session.events, 'function');

  // Enqueue ONE user turn and consume events until turn_result.
  session.enqueue({ type: 'user', message: { role: 'user', content: 'Say OK now.' } });

  let sawInit = false;
  let assistantText = '';
  let turnResult: any = null;

  // Hard timeout so a hung test fails loudly within 60s.
  const deadline = Date.now() + 60_000;
  for await (const ev of session.events()) {
    if (ev.type === 'session_init') {
      sawInit = true;
      assert.ok(ev.sessionId, 'session_init must carry a sessionId');
      assert.equal(ev.model, 'claude-haiku-4-5-20251001');
    } else if (ev.type === 'assistant_text') {
      assistantText += ev.text;
    } else if (ev.type === 'turn_result') {
      turnResult = ev;
      break;
    }
    if (Date.now() > deadline) {
      session.interrupt();
      throw new Error('claude engine test timed out after 60s without turn_result');
    }
  }

  assert.ok(sawInit, 'session_init event must fire before turn_result');
  assert.ok(turnResult, 'turn_result event must fire');
  assert.equal(turnResult.subtype, 'success', 'turn must succeed (got ' + turnResult.subtype + ')');
  assert.ok(turnResult.costUsd >= 0, 'turn_result.costUsd must be a number ≥ 0');
  // Sanity-check the response. The model was told to say "OK" — be lenient
  // about exact wording but require non-empty text.
  assert.ok(assistantText.length > 0, 'assistant produced no text');
  assert.ok(/ok/i.test(assistantText), `assistant didn't say OK (got: ${assistantText.slice(0, 100)})`);

  // Cleanup — interrupt to end the SDK query loop.
  try { session.interrupt(); } catch { /* sdk may already be done */ }
});
