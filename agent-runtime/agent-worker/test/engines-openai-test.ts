#!/usr/bin/env tsx
// Layer B — openai (OpenAI-compatible HTTP) engine roundtrip.
//
// Proves the openai.engine.ts adapter wires correctly. This engine speaks
// OpenAI-wire to ANY OpenAI-compatible endpoint (vLLM, Ollama, LM Studio,
// llama.cpp). The test uses whatever endpoint OPENAI_BASE_URL points at.
//
// REQUIRES:
//   • OPENAI_BASE_URL in env (e.g. http://localhost:11434/v1 for local Ollama)
//   • A model available at that endpoint, named via AGENT_MODEL (or the
//     test default 'llama3.1:8b')
//   • OPENAI_API_KEY is OPTIONAL — many local servers accept any value.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL;

test('openai engine: HTTP roundtrip against an OpenAI-compatible endpoint', async () => {
  if (!OPENAI_BASE_URL) {
    throw new Error('OPENAI_BASE_URL env var is required for this test (e.g. http://localhost:11434/v1 for Ollama). Operator selection: fail-if-missing.');
  }

  // openai.engine reads AGENT_MODEL → fall back if unset.
  const model = process.env.AGENT_MODEL || 'llama3.1:8b';
  process.env.AGENT_MODEL = model;

  await import('../src/engineHost'); // engine-package host bindings
  const { openaiEngine: engine } = await import('@nomik/agent-engine');
  assert.equal(engine.name, 'openai');

  const session = engine.openSession({
    threadId: 'test-openai-roundtrip',
    systemPrompt: 'You are a test agent. When asked, respond with exactly "OK" and nothing else.',
    model,
    mcp: [],
    history: [],
    maxTurns: 3,
  });
  assert.ok(session);
  assert.equal(typeof session.getHistory, 'function', 'openai engine must expose getHistory');

  session.enqueue({ type: 'user', message: { role: 'user', content: 'Say OK now.' } });

  let sawInit = false;
  let assistantText = '';
  let turnResult: any = null;
  const deadline = Date.now() + 60_000;
  for await (const ev of session.events()) {
    if (ev.type === 'session_init') {
      sawInit = true;
      assert.equal(ev.model, model);
      assert.ok(ev.sessionId, 'openai engine generates a process-local sessionId');
    } else if (ev.type === 'assistant_text') {
      assistantText += ev.text;
    } else if (ev.type === 'turn_result') {
      turnResult = ev;
      break;
    }
    if (Date.now() > deadline) {
      session.dispose?.();
      throw new Error(`openai engine test timed out after 60s against ${OPENAI_BASE_URL}`);
    }
  }

  assert.ok(sawInit, 'session_init must fire');
  assert.ok(turnResult, 'turn_result must fire');
  assert.equal(turnResult.subtype, 'success', `turn failed: ${turnResult.error || '(no error info)'}`);
  // openai engine's cost is ALWAYS 0 (local/free endpoints aren't billed
  // through the cost ledger). This is the load-bearing assertion that the
  // 'local' mode wire shape stays consistent.
  assert.equal(turnResult.costUsd, 0, 'openai engine reports costUsd=0 (mode=local)');
  assert.ok(assistantText.length > 0, 'assistant produced no text');

  session.dispose?.();
});

test('openai engine: gracefully reports error when OPENAI_BASE_URL is empty at runtime', async () => {
  // Smoke for the no-baseUrl error path. We mutate env JUST for the import,
  // then restore it. (This test runs even WITHOUT a real endpoint — it's the
  // negative path.)
  const original = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = '';
  try {
    // Force re-import by appending a cache-buster query (Node module cache
    // honors URL identity for ESM)
    await import('../src/engineHost'); // engine-package host bindings
  const { openaiEngine: engine } = await import('@nomik/agent-engine');
    const session = engine.openSession({
      threadId: 'test-openai-no-url',
      systemPrompt: 'test',
      model: 'no-server-model',
      mcp: [],
      maxTurns: 1,
    });
    session.enqueue({ type: 'user', message: { role: 'user', content: 'hello' } });

    let sawErr = false;
    for await (const ev of session.events()) {
      if (ev.type === 'turn_result') {
        // The engine emits an immediate turn_result with subtype 'error' when
        // OPENAI_BASE_URL is empty (the loop exits after the first error).
        if (ev.subtype === 'error' && /OPENAI_BASE_URL/i.test(ev.error || '')) sawErr = true;
        break;
      }
    }
    assert.ok(sawErr, 'openai engine must surface OPENAI_BASE_URL-not-set as a turn_result error');
    session.dispose?.();
  } finally {
    if (original === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = original;
  }
});
