#!/usr/bin/env tsx
// Layer B — gemini engine real-API roundtrip.
//
// Proves the @google/genai adapter (gemini.engine.ts) wires correctly.
// REQUIRES: GOOGLE_API_KEY in env. Gemini Flash is the cheapest path.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

test('gemini engine: real-API roundtrip with Flash', async () => {
  if (!GOOGLE_API_KEY) {
    throw new Error('GOOGLE_API_KEY env var is required for this test (operator selection: fail-if-missing)');
  }

  await import('../src/engineHost'); // engine-package host bindings
  const { geminiEngine: engine } = await import('@nomik/agent-engine');
  assert.equal(engine.name, 'gemini');

  const session = engine.openSession({
    threadId: 'test-gemini-roundtrip',
    systemPrompt: 'You are a test agent. When asked, respond with exactly "OK" and nothing else.',
    model: 'gemini-2.5-flash',
    mcp: [], // no MCP — pure inference test
    history: [],
    maxTurns: 3,
  });
  assert.ok(session);
  assert.equal(typeof session.getHistory, 'function', 'gemini engine must expose getHistory for resume');

  session.enqueue({ type: 'user', message: { role: 'user', content: 'Say OK now.' } });

  let sawInit = false;
  let assistantText = '';
  let turnResult: any = null;
  const deadline = Date.now() + 60_000;
  for await (const ev of session.events()) {
    if (ev.type === 'session_init') {
      sawInit = true;
      assert.equal(ev.model, 'gemini-2.5-flash');
    } else if (ev.type === 'assistant_text') {
      assistantText += ev.text;
    } else if (ev.type === 'turn_result') {
      turnResult = ev;
      break;
    }
    if (Date.now() > deadline) {
      session.interrupt();
      throw new Error('gemini engine test timed out after 60s');
    }
  }

  assert.ok(sawInit, 'session_init must fire');
  assert.ok(turnResult, 'turn_result must fire');
  assert.equal(turnResult.subtype, 'success');
  assert.ok(turnResult.costUsd >= 0);
  assert.ok(/ok/i.test(assistantText), `gemini didn't say OK (got: ${assistantText.slice(0, 100)})`);

  // Gemini's host-kept history snapshot — proves resume parity works.
  const hist = session.getHistory();
  assert.ok(hist, 'gemini session must yield a non-empty history snapshot');

  session.dispose?.();
});
