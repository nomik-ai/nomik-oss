#!/usr/bin/env tsx
// activememory-3 / context-cache-1 (COGNITIVE-PRIMITIVES-AUDIT §2.2). The activeMemory
// UserPromptSubmit hook injects recalled lessons via `submitOut.injectedContext`. The codebase
// invariant is that MUTATING per-turn context rides the USER turn (as budgetNote / skillLine /
// connectorLine already do) — never the cached system prefix, because caching is prefix-based and
// mutating the 1h system block re-charges the whole system+tools prefix every memory-bearing turn.
//
// Before the fix, claude.engine concatenated injectedContext onto `effectiveSystem` (the per-agent
// 1h cache tail), so the `system` param drifted on every turn whose recall differed → the 1h cache
// was busted turn-over-turn. This test drives TWO turns whose recalled memory DIFFERS (a stubbed
// knowledge-search returns a turn-specific body) and asserts:
//   1. the `system` blocks are BYTE-IDENTICAL across the two turns (cache survives), and
//   2. the recall text appears on the per-turn USER message (the injection moved, not vanished).
//
// RED on main: assertion (1) fails — system[1] carries the turn-1 recall, system[2] the turn-2
// recall, so they differ. GREEN after the fix: system is stable; recall rides the user turn.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/engineHost'; // engine-package host bindings (BUILT_IN_TOOLS + defaultHooks)
import { claudeEngine } from '@nomik/agent-engine';

interface CreateParams {
  system: Array<{ type: string; text: string; cache_control?: { type: string; ttl?: string } }>;
  tools: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: unknown }>;
}

/** Fake Anthropic client — records every stream() request, always ends the turn with text. */
function fakeClient(calls: CreateParams[]) {
  const finalMessage = async () => ({
    id: 'm', model: 'claude-sonnet-4-6', role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
  return {
    messages: {
      stream: (params: CreateParams) => {
        calls.push(params);
        return {
          async *[Symbol.asyncIterator]() { /* text-only turn: no streamed blocks */ },
          finalMessage,
          abort: () => {},
        };
      },
    },
  };
}

/** Flatten any message content (string OR content-block array) to a single searchable string. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : ''))
      .join('\n');
  }
  return '';
}

// One distinct procedural lesson per turn → injectedContext DIFFERS between the two turns. The note
// is procedural (no data-term + assertion, no conversion) so the activeMemory poison-gate injects
// its BODY rather than withholding it (see isDeclarativeDataClaim).
function lessonForTurn(turn: number): { id: string; title: string; body: string; scope: string } {
  return {
    id: `mem-${turn}`,
    title: `Lesson recorded on turn ${turn}`,
    body: `Run the project linter before you open a pull request on turn ${turn}.`,
    scope: 'agent',
  };
}

test('activememory-cache: system blocks are byte-stable across two turns whose recall DIFFERS; recall rides the USER turn', async () => {
  // Drive the REAL activeMemory hook deterministically via a stubbed fetch + env, so injectedContext
  // is non-empty AND turn-specific without any network.
  const prevEnv = {
    WORKSPACES_API_URL: process.env.WORKSPACES_API_URL,
    AGENT_API_TOKEN: process.env.AGENT_API_TOKEN,
    ACTIVE_MEMORY: process.env.ACTIVE_MEMORY,
    AGENT_API_TOKEN_FILE: process.env.AGENT_API_TOKEN_FILE,
  };
  process.env.WORKSPACES_API_URL = 'http://memory.test.invalid';
  process.env.AGENT_API_TOKEN = 'test-token';
  process.env.AGENT_API_TOKEN_FILE = '/nonexistent/agent-token'; // force env-seed fallback
  delete process.env.ACTIVE_MEMORY;

  const realFetch = globalThis.fetch;
  let currentTurn = 0;
  // @ts-expect-error — test stub; the hook only reads .ok and .json().
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ data: { hits: [{ item: lessonForTurn(currentTurn) }] } }),
  });

  const calls: CreateParams[] = [];
  const session = claudeEngine.openSession({
    threadId: `activemem.cache.${Date.now()}`,
    systemPrompt: 'You are a stable test agent.',
    _client: fakeClient(calls) as never,
  });

  try {
    // Turn 1 — query carries ≥8 chars + a salient word ("linter") so the hook fires and recalls turn-1's lesson.
    currentTurn = 1;
    session.enqueue({ type: 'user', message: { role: 'user', content: 'run the linter please now' } });
    for await (const ev of session.events()) { if (ev.type === 'turn_result') break; }

    // Turn 2 — same salient surface, but the stubbed store now returns turn-2's DIFFERENT lesson.
    currentTurn = 2;
    session.enqueue({ type: 'user', message: { role: 'user', content: 'run the linter please now' } });
    for await (const ev of session.events()) { if (ev.type === 'turn_result') break; }
  } finally {
    session.dispose();
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }

  assert.equal(calls.length, 2, 'expected exactly two recorded turns');

  const user1 = contentText(calls[0].messages[calls[0].messages.length - 1].content);
  const user2 = contentText(calls[1].messages[calls[1].messages.length - 1].content);
  const sys1 = JSON.stringify(calls[0].system);
  const sys2 = JSON.stringify(calls[1].system);

  // Sanity: the recall actually FIRED and differed per turn (else cache stability would be trivial).
  // We don't yet care WHERE it landed (system or user) — just that the stubbed store was consulted.
  assert.ok(/turn 1/.test(user1 + sys1), 'turn-1 recall must appear somewhere in the turn-1 request (recall must fire)');
  assert.ok(/turn 2/.test(user2 + sys2), 'turn-2 recall must appear somewhere in the turn-2 request (recall must fire)');

  // (2) The recall must ride the USER message, NOT the system prefix.
  assert.ok(!/turn 1/.test(sys1), 'recall must NOT land in the system prefix (turn 1)');
  assert.ok(!/turn 2/.test(sys2), 'recall must NOT land in the system prefix (turn 2)');
  assert.ok(/<recall>/.test(user1), 'recall must be wrapped in a <recall> block on the user turn');

  // (1) THE INVARIANT: the system prefix is byte-identical across the two turns even though the
  // recalled memory differed → the per-agent 1h cache survives every memory-bearing turn.
  assert.equal(sys2, sys1, 'system prefix drifted between turns whose only difference is recalled memory — busts the 1h cache (activememory-3)');
});
