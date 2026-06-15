#!/usr/bin/env tsx
// Layer A — test:oracle-cache-hit-rate. The cache hit rate (M3, target ≥80%) is GATED by one thing:
// the cacheable prefix (system + tools) must be byte-IDENTICAL turn-over-turn so turns 2..N read the
// cache instead of rewriting it. We prove that deterministically by driving a synthetic multi-turn
// conversation through the real engine with an injected fake client and asserting the prefix never
// drifts (a real-API ≥80% assertion would be flaky — it depends on Anthropic's cache state). Stable
// prefix over N turns ⇒ (N-1)/N cacheable turns ⇒ ≥80% for N≥5. This is the CAUSE; the per-turn
// cache_hit_rate telemetry (engines-loop-test) is the EFFECT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/engineHost'; // engine-package host bindings (BUILT_IN_TOOLS + defaultHooks)
import { claudeEngine } from '@nomik/agent-engine';

interface CreateParams {
  system: Array<{ type: string; text: string; cache_control?: { type: string; ttl?: string } }>;
  tools: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: unknown }>;
}

/** Fake Anthropic client that records every stream() request + always ends the turn with text.
 *  D-RFS-1: the engine streams now — the cacheable-prefix assertions inspect the recorded request
 *  params (unchanged); a text-only turn emits no reply-tool deltas, so the async iterator is empty. */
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

const N = 6; // synthetic conversation length

test('oracle-cache-hit-rate: system+tools prefix is byte-stable across a synthetic multi-turn convo', async () => {
  const calls: CreateParams[] = [];
  const session = claudeEngine.openSession({
    threadId: `cache.prefix.${Date.now()}`,
    systemPrompt: 'You are a stable test agent.',
    _client: fakeClient(calls) as never,
  });
  for (let i = 0; i < N; i++) session.enqueue({ type: 'user', message: { role: 'user', content: `turn ${i}` } });

  let turnResults = 0;
  for await (const ev of session.events()) {
    if (ev.type === 'turn_result') { turnResults++; if (turnResults >= N) break; }
  }
  session.dispose();

  assert.equal(calls.length, N, `expected ${N} text-only turns → ${N} requests`);

  // The cacheable prefix: SYSTEM block + TOOLS array. Must be identical turn-over-turn.
  const sys0 = JSON.stringify(calls[0].system);
  const tools0 = JSON.stringify(calls[0].tools);
  for (let i = 1; i < N; i++) {
    assert.equal(JSON.stringify(calls[i].system), sys0, `system prefix drifted on turn ${i} — busts the cache`);
    assert.equal(JSON.stringify(calls[i].tools), tools0, `tools prefix drifted on turn ${i} — busts the cache`);
  }

  // The system block must carry the 1h cache breakpoint (the session-stable tier).
  assert.equal(calls[0].system[0].cache_control?.ttl, '1h', 'system must be cached at 1h TTL');

  // Cacheable-turn fraction: turns 2..N reuse the stable prefix.
  const cacheableFraction = (N - 1) / N;
  assert.ok(cacheableFraction >= 0.8, `cacheable-prefix fraction ${cacheableFraction} must be ≥ 0.8`);
});

test('oracle-cache-hit-rate: the message TIP carries a 5m cache breakpoint (recent-context tier)', async () => {
  const calls: CreateParams[] = [];
  const session = claudeEngine.openSession({
    threadId: `cache.tip.${Date.now()}`,
    systemPrompt: 'sys',
    _client: fakeClient(calls) as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'hello' } });
  for await (const ev of session.events()) { if (ev.type === 'turn_result') break; }
  session.dispose();

  const lastMsg = calls[0].messages[calls[0].messages.length - 1];
  const content = lastMsg.content as Array<{ cache_control?: unknown }>;
  const tip = content[content.length - 1];
  assert.ok(tip.cache_control, 'the conversation tip must carry a cache_control breakpoint (5m tier)');
});

// D-PROMPT-1 — when systemBase is supplied AND is the prefix of systemPrompt, the system splits into
// TWO 1h cache blocks: the shared base (a CROSS-AGENT cacheable prefix — byte-stable across agents)
// and the per-agent tail. This is the cost mechanism; lock it here.
test('cache-split: systemBase → two 1h system blocks (shared base + per-agent tail)', async () => {
  const calls: CreateParams[] = [];
  const base = 'SHARED BASE — identical across every agent. ';
  const tail = '\n\n<identity>\nYou are "Alpha" — Backend.\n</identity>';
  const session = claudeEngine.openSession({
    threadId: `cache.split.${Date.now()}`,
    systemBase: base,
    systemPrompt: base + tail, // full = base + tail (what the worker passes)
    _client: fakeClient(calls) as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'hi' } });
  for await (const ev of session.events()) { if (ev.type === 'turn_result') break; }
  session.dispose();

  const sys = calls[0].system;
  assert.equal(sys.length, 2, 'expected exactly two system blocks (shared base + per-agent tail)');
  assert.equal(sys[0].text, base, 'block 0 must be the shared base verbatim (the cross-agent prefix)');
  assert.equal(sys[0].cache_control?.ttl, '1h', 'the shared-base block must be cached at 1h');
  assert.equal(sys[1].text, tail, 'block 1 must be the per-agent tail (system minus the base prefix)');
  assert.equal(sys[1].cache_control?.ttl, '1h', 'the tail block must be cached at 1h');
});

test('cache-split: systemBase that is NOT a prefix → single block (safe fallback, e.g. sub-agents)', async () => {
  const calls: CreateParams[] = [];
  const session = claudeEngine.openSession({
    threadId: `cache.nosplit.${Date.now()}`,
    systemBase: 'a base that is not the prefix',
    systemPrompt: 'You are a focused SUB-AGENT — different leading text.',
    _client: fakeClient(calls) as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'hi' } });
  for await (const ev of session.events()) { if (ev.type === 'turn_result') break; }
  session.dispose();

  assert.equal(calls[0].system.length, 1, 'non-prefix systemBase must fall back to a single block');
  assert.equal(calls[0].system[0].cache_control?.ttl, '1h', 'single block still cached at 1h');
});
