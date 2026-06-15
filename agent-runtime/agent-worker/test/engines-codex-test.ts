#!/usr/bin/env tsx
// Layer B — codex engine real-API roundtrip.
//
// Proves the @openai/codex-sdk adapter (codex.engine.ts) wires correctly.
// The SDK wraps the `codex` CLI binary, which it spawns; that binary must
// be on PATH (installed by the cli-binaries Docker stage in production,
// or via `npm install -g @openai/codex` locally).
//
// REQUIRES: OPENAI_API_KEY in env + `codex` binary on PATH.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

test('codex engine: real-API roundtrip with gpt-5-codex', async () => {
  if (!OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY env var is required for this test (operator selection: fail-if-missing)');
  }

  // Verify the codex CLI is on PATH — the SDK spawns it.
  try {
    execSync('codex --version', { stdio: 'pipe', timeout: 5000 });
  } catch {
    throw new Error('`codex` CLI must be on PATH for this test. Install via `npm install -g @openai/codex@0.133.0` or run inside the agent-runtime container.');
  }

  await import('../src/engineHost'); // engine-package host bindings
  const { codexEngine: engine } = await import('@nomik/agent-engine');
  assert.equal(engine.name, 'codex');

  const session = engine.openSession({
    threadId: 'test-codex-roundtrip',
    systemPrompt: 'You are a test agent. When asked, respond with exactly "OK" and nothing else.',
    model: 'gpt-5-codex',
    mcp: [], // skip MCP wiring — pure inference path
    maxTurns: 3,
  });
  assert.ok(session);

  session.enqueue({ type: 'user', message: { role: 'user', content: 'Say OK now.' } });

  let sawInit = false;
  let assistantText = '';
  let turnResult: any = null;
  const deadline = Date.now() + 90_000; // codex CLI spawn is slower than the SDK calls
  for await (const ev of session.events()) {
    if (ev.type === 'session_init') {
      sawInit = true;
      assert.equal(ev.model, 'gpt-5-codex');
    } else if (ev.type === 'assistant_text') {
      assistantText += ev.text;
    } else if (ev.type === 'turn_result') {
      turnResult = ev;
      break;
    }
    if (Date.now() > deadline) {
      session.interrupt();
      throw new Error('codex engine test timed out after 90s');
    }
  }

  assert.ok(sawInit, 'session_init must fire');
  assert.ok(turnResult, 'turn_result must fire');
  assert.equal(turnResult.subtype, 'success');
  assert.ok(turnResult.costUsd >= 0);
  assert.ok(/ok/i.test(assistantText), `codex didn't say OK (got: ${assistantText.slice(0, 100)})`);

  session.dispose?.();
});
