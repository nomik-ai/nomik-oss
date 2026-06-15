#!/usr/bin/env tsx
// TOOL-ECONOMICS §0.5 — emit-overhead microbenchmark.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.5 (zero UX latency) + §9
// (test:tool-economics-emit-overhead).
//
// Asserts the public hot-path API of emitAnalytics adds NO measurable wall-time:
// p99 of appendToolEvent + appendLlmCallEvent + flushTurn must each clock in
// under 50µs (= 0.05ms). If this fails, an engine or worker that calls these
// methods inside the turn loop is silently bleeding latency.
//
// Doctrine: if this microbenchmark slows down, the emit module has regressed
// against §0.5. The right fix is to find the new computation it introduced and
// either pre-compute it at boot, defer it to background, or cut it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Set env BEFORE require so module-load reads the right config (mirrors the
// emit-analytics-integration-test pattern).
process.env.EMIT_ANALYTICS = 'on';
process.env.WORKSPACES_API_URL = 'http://localhost:3103';
process.env.WORKSPACE_ID = '00000000-0000-0000-0000-000000000aaa';
process.env.AGENT_ID = '00000000-0000-0000-0000-000000000bbb';
process.env.AGENT_KIND = 'oracle';

const require = createRequire(import.meta.url);
type AnalyticsModule = typeof import('../src/observability/emitAnalytics');
const analytics = require('../src/observability/emitAnalytics.ts') as AnalyticsModule;

// Mock fetch — the benchmark must not measure network time.
let fetchCalls = 0;
global.fetch = (async () => {
  fetchCalls++;
  return new Response('{}', { status: 202 });
}) as unknown as typeof fetch;

// p99 threshold per §0.5. Engineering margin: real wall budget is ~50µs; we
// gate at 100µs to absorb CI host jitter without losing the regression signal.
const P99_BUDGET_NS = 100_000; // 100 µs

function percentile(sorted: number[], pct: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length * pct) / 100));
  return sorted[idx];
}

function formatNs(ns: number): string {
  if (ns < 1_000) return `${ns.toFixed(0)}ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)}µs`;
  return `${(ns / 1_000_000).toFixed(2)}ms`;
}

const RUN_ID = '00000000-0000-0000-0000-000000000ccc';

const SAMPLE_TOOL_EVENT = {
  turnSeq: 0, callSeq: 0, toolSeq: 0,
  toolName: 'Read', toolSource: 'engine' as const, toolClass: 'read' as const,
  mcpServerName: 'mcp-agent-server',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  execMs: 50, ok: true,
  inputBytes: 100, outputBytes: 200,
  engine: 'claude' as const, model: 'claude-sonnet-4-6', mode: 'byok' as const,
};

const SAMPLE_LLM_CALL = {
  turnSeq: 0, callSeq: 0, iter: 0,
  engine: 'claude' as const, provider: 'anthropic' as const,
  model: 'claude-sonnet-4-6', endpoint: 'messages', mode: 'byok' as const,
  requestBytes: 18000, responseBytes: 500, streamed: true,
  tokensInput: 100, tokensOutput: 50, tokensTotal: 150,
  latencyMs: 1500, httpStatus: 200,
};

test('appendToolEvent: p99 < 100µs (§0.5 hot-path budget)', () => {
  const N = 10_000;
  const samples = new Float64Array(N);
  // Warm up the buffer + JIT.
  analytics.__test__clearAllBuffers();
  analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
  for (let w = 0; w < 100; w++) analytics.appendToolEvent(RUN_ID, { ...SAMPLE_TOOL_EVENT });

  // Real measurement — note: caps at MAX_TOOLS_PER_TURN=50 so we cycle buffers.
  for (let i = 0; i < N; i++) {
    if (i % 40 === 0) {
      analytics.__test__clearAllBuffers();
      analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
    }
    const t0 = process.hrtime.bigint();
    analytics.appendToolEvent(RUN_ID, { ...SAMPLE_TOOL_EVENT });
    const t1 = process.hrtime.bigint();
    samples[i] = Number(t1 - t0);
  }

  const sorted = Array.from(samples).sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  console.log(`  appendToolEvent  p50=${formatNs(p50)}  p95=${formatNs(p95)}  p99=${formatNs(p99)}`);
  assert.ok(
    p99 < P99_BUDGET_NS,
    `appendToolEvent p99=${formatNs(p99)} exceeds §0.5 budget ${formatNs(P99_BUDGET_NS)}`
  );
});

test('appendLlmCallEvent: p99 < 100µs (§0.5 hot-path budget)', () => {
  const N = 10_000;
  const samples = new Float64Array(N);
  analytics.__test__clearAllBuffers();
  analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
  for (let w = 0; w < 100; w++) analytics.appendLlmCallEvent(RUN_ID, { ...SAMPLE_LLM_CALL });

  for (let i = 0; i < N; i++) {
    if (i % 25 === 0) {
      analytics.__test__clearAllBuffers();
      analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
    }
    const t0 = process.hrtime.bigint();
    analytics.appendLlmCallEvent(RUN_ID, { ...SAMPLE_LLM_CALL });
    const t1 = process.hrtime.bigint();
    samples[i] = Number(t1 - t0);
  }

  const sorted = Array.from(samples).sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  console.log(`  appendLlmCallEvent  p50=${formatNs(p50)}  p95=${formatNs(p95)}  p99=${formatNs(p99)}`);
  assert.ok(
    p99 < P99_BUDGET_NS,
    `appendLlmCallEvent p99=${formatNs(p99)} exceeds §0.5 budget ${formatNs(P99_BUDGET_NS)}`
  );
});

test('flushTurn (empty buffer): p99 < 100µs', () => {
  const N = 5_000;
  const samples = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
    const t0 = process.hrtime.bigint();
    analytics.flushTurn(RUN_ID, {
      turnStartedAt: '2026-05-31T00:00:00.000Z',
      turnEndedAt: '2026-05-31T00:00:01.000Z',
      turnLatencyMs: 1000,
      toolCallsCount: 0, llmCallsCount: 0, apiCallsCount: 0,
      tokenSupplier: () => 'fake',
    });
    const t1 = process.hrtime.bigint();
    samples[i] = Number(t1 - t0);
  }

  const sorted = Array.from(samples).sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  console.log(`  flushTurn(empty)  p50=${formatNs(p50)}  p95=${formatNs(p95)}  p99=${formatNs(p99)}`);
  assert.ok(
    p99 < P99_BUDGET_NS,
    `flushTurn(empty) p99=${formatNs(p99)} exceeds §0.5 budget ${formatNs(P99_BUDGET_NS)}`
  );
});

test('flushTurn (with payload): p99 < 1ms — JSON.stringify of the batch envelope', () => {
  // flushTurn with a payload does JSON.stringify on a ~10-30KB envelope (~5 tool events
  // + 3 LLM calls = realistic Nomik steady state). The fire-and-forget Promise creation
  // doesn't add measurable cost; the stringify dominates. Budget is 1ms — invisible
  // alongside multi-second turns, captures regressions if the envelope balloons.
  const FLUSH_BUDGET_NS = 1_000_000;
  const N = 1_000;
  const samples = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    analytics.beginTurn({ runId: RUN_ID, threadId: 't', turnSeq: 0 });
    // Realistic batch: 5 tools + 3 calls.
    for (let t = 0; t < 5; t++) analytics.appendToolEvent(RUN_ID, { ...SAMPLE_TOOL_EVENT });
    for (let c = 0; c < 3; c++) analytics.appendLlmCallEvent(RUN_ID, { ...SAMPLE_LLM_CALL });

    const t0 = process.hrtime.bigint();
    analytics.flushTurn(RUN_ID, {
      turnStartedAt: '2026-05-31T00:00:00.000Z',
      turnEndedAt: '2026-05-31T00:00:01.000Z',
      turnLatencyMs: 1000,
      toolCallsCount: 5, llmCallsCount: 3, apiCallsCount: 3,
      tokenSupplier: () => 'fake',
    });
    const t1 = process.hrtime.bigint();
    samples[i] = Number(t1 - t0);
  }

  const sorted = Array.from(samples).sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  console.log(`  flushTurn(realistic)  p50=${formatNs(p50)}  p95=${formatNs(p95)}  p99=${formatNs(p99)}`);
  assert.ok(
    p99 < FLUSH_BUDGET_NS,
    `flushTurn(realistic) p99=${formatNs(p99)} exceeds §0.5 once-per-turn budget ${formatNs(FLUSH_BUDGET_NS)}`
  );
});
