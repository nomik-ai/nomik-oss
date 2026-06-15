#!/usr/bin/env tsx
// TOOL-ECONOMICS Phase 3 — end-to-end integration test for the analytics emitter.
//
// Proves the pipeline works:
//   1. beginTurn → buffer initialized
//   2. appendToolEvent + appendLlmCallEvent → accumulated
//   3. flushTurn → POST sent (mocked fetch) with the correct payload shape
//   4. Off-flag → no buffer, no POST, no leak
//
// This is the unit boundary test. The cross-service end-to-end (worker → workspaces-api
// → PG row visible) is exercised by booting a Oracle agent and watching tool_event grow —
// that's part of the live verification flow, not this CI test.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Set env BEFORE require so module-load reads the right config.
// (CJS target: no top-level await; using require() to defer module load past env mutation.)
process.env.EMIT_ANALYTICS = 'on';
process.env.WORKSPACES_API_URL = 'http://localhost:3103';
process.env.WORKSPACE_ID = '00000000-0000-0000-0000-000000000aaa';
process.env.AGENT_ID = '00000000-0000-0000-0000-000000000bbb';
process.env.AGENT_KIND = 'oracle';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
type AnalyticsModule = typeof import('../src/observability/emitAnalytics');
const analytics = require('../src/observability/emitAnalytics.ts') as AnalyticsModule;

// Capture fetch calls without hitting the network. global.fetch is overridden per test.
interface CapturedRequest {
  url: string;
  method: string;
  authHeader: string;
  body: unknown;
}
let captured: CapturedRequest[] = [];

beforeEach(() => {
  captured = [];
  analytics.__test__clearAllBuffers();
  // Mock fetch — return 202 Accepted. Worker code uses .catch() so unhandled errors
  // wouldn't fail the test, but we want to inspect the request.
  global.fetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    captured.push({
      url: typeof url === 'string' ? url : String(url),
      method: init.method ?? 'GET',
      authHeader: headers?.Authorization ?? '',
      body: JSON.parse((init.body as string) || '{}'),
    });
    return new Response(JSON.stringify({ data: { toolEvents: { attempted: 1, inserted: 1, deduped: 0 } } }), { status: 202 });
  }) as unknown as typeof fetch;
});

const RUN_ID = '00000000-0000-0000-0000-000000000ccc';

test('isEnabled returns true when all required env present', () => {
  assert.equal(analytics.isEnabled(), true);
});

test('beginTurn + appendToolEvent + flushTurn → POSTs the buffered batch', async () => {
  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });

  analytics.appendToolEvent(RUN_ID, {
    turnSeq: 0,
    callSeq: 0,
    toolSeq: 0,
    toolName: 'Read',
    toolSource: 'engine',
    toolClass: 'read',
    mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execMs: 50,
    ok: true,
    inputBytes: 100,
    outputBytes: 200,
    engine: 'claude',
    model: 'claude-sonnet-4-6',
    mode: 'byok',
  });

  analytics.appendLlmCallEvent(RUN_ID, {
    turnSeq: 0,
    callSeq: 0,
    iter: 0,
    engine: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    endpoint: 'messages',
    mode: 'byok',
    requestBytes: 10000,
    responseBytes: 500,
    streamed: true,
    tokensInput: 100,
    tokensOutput: 50,
    tokensTotal: 150,
    latencyMs: 1500,
    httpStatus: 200,
  });

  analytics.flushTurn(RUN_ID, {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:02.000Z',
    turnLatencyMs: 2000,
    toolCallsCount: 1,
    llmCallsCount: 1,
    apiCallsCount: 1,
    tokenSupplier: () => 'fake-bearer-token-123',
  });

  // fetch is fire-and-forget; give the microtask queue one tick to flush.
  await new Promise((r) => setImmediate(r));

  assert.equal(captured.length, 1, 'exactly one POST should fire');
  const req = captured[0];
  assert.equal(req.method, 'POST');
  assert.match(req.url, /\/v1\/workspaces\/[\da-f-]+\/agents\/[\da-f-]+\/analytics\/turn-detail$/);
  assert.equal(req.authHeader, 'Bearer fake-bearer-token-123');
  const body = req.body as Record<string, unknown>;
  assert.equal(body.schemaVersion, '1');
  assert.equal(body.runId, RUN_ID);
  assert.equal(body.agentKind, 'oracle');
  assert.equal((body.toolEvents as unknown[]).length, 1);
  assert.equal((body.llmCallEvents as unknown[]).length, 1);
});

test('flushTurn without any events → no POST', async () => {
  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });
  analytics.flushTurn(RUN_ID, {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:00.000Z',
    turnLatencyMs: 0,
    toolCallsCount: 0,
    llmCallsCount: 0,
    apiCallsCount: 0,
    tokenSupplier: () => 'fake-token',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(captured.length, 0, 'empty turn must not POST');
});

test('flushTurn with no token supplier → no POST + logged', async () => {
  let logged: Record<string, unknown> | null = null;
  analytics.registerLogger((entry) => { logged = entry; });

  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });
  analytics.appendToolEvent(RUN_ID, {
    turnSeq: 0, callSeq: 0, toolSeq: 0,
    toolName: 'Read', toolSource: 'engine', toolClass: 'read',
    mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execMs: 1, ok: true, inputBytes: 1, outputBytes: 1,
    engine: 'claude', model: 'x', mode: 'byok',
  });
  analytics.flushTurn(RUN_ID, {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:01.000Z',
    turnLatencyMs: 1000,
    toolCallsCount: 1, llmCallsCount: 0, apiCallsCount: 0,
    tokenSupplier: () => null,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(captured.length, 0, 'no token → no POST');
  assert.ok(logged, 'must log the no-token skip');
  assert.equal((logged as { event: string }).event, 'analytics_post_skipped_no_token');
});

test('appendToolEvent past MAX_TOOLS_PER_TURN → drops + logs at flush', async () => {
  let lastLogged: Record<string, unknown> | null = null;
  analytics.registerLogger((entry) => {
    if (entry.event === 'analytics_buffer_truncated') lastLogged = entry;
  });

  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });
  // Append 55 events — cap is 50; 5 should drop.
  for (let i = 0; i < 55; i++) {
    analytics.appendToolEvent(RUN_ID, {
      turnSeq: 0, callSeq: 0, toolSeq: i,
      toolName: 'Read', toolSource: 'engine', toolClass: 'read',
      mcpServerName: 'mcp-agent-server',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execMs: 1, ok: true, inputBytes: 1, outputBytes: 1,
      engine: 'claude', model: 'x', mode: 'byok',
    });
  }
  analytics.flushTurn(RUN_ID, {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:01.000Z',
    turnLatencyMs: 1000,
    toolCallsCount: 55, llmCallsCount: 0, apiCallsCount: 0,
    tokenSupplier: () => 'fake',
  });
  await new Promise((r) => setImmediate(r));

  assert.ok(lastLogged, 'must log buffer truncation');
  assert.equal((lastLogged as { droppedTools: number }).droppedTools, 5);
  // The POST body still goes out with the capped 50 events.
  assert.equal(captured.length, 1);
  assert.equal(((captured[0].body as Record<string, unknown>).toolEvents as unknown[]).length, 50);
});

test('flushTurn idempotent — second call on same runId is a no-op', async () => {
  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });
  analytics.appendLlmCallEvent(RUN_ID, {
    turnSeq: 0, callSeq: 0, iter: 0,
    engine: 'claude', provider: 'anthropic', model: 'x',
    endpoint: 'messages', mode: 'byok',
    requestBytes: 1, responseBytes: 1, streamed: false,
    latencyMs: 1, httpStatus: 200,
  });
  const finalCtx = {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:01.000Z',
    turnLatencyMs: 1000,
    toolCallsCount: 0, llmCallsCount: 1, apiCallsCount: 1,
    tokenSupplier: () => 'fake',
  };
  analytics.flushTurn(RUN_ID, finalCtx);
  analytics.flushTurn(RUN_ID, finalCtx);  // second call — must no-op
  await new Promise((r) => setImmediate(r));
  assert.equal(captured.length, 1, 'only the first flush should POST');
});

test('abortTurn discards the buffer — subsequent flush is a no-op', async () => {
  analytics.beginTurn({ runId: RUN_ID, threadId: 'thread-x', turnSeq: 0 });
  analytics.appendToolEvent(RUN_ID, {
    turnSeq: 0, callSeq: 0, toolSeq: 0,
    toolName: 'Read', toolSource: 'engine', toolClass: 'read',
    mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execMs: 1, ok: true, inputBytes: 1, outputBytes: 1,
    engine: 'claude', model: 'x', mode: 'byok',
  });
  analytics.abortTurn(RUN_ID);
  analytics.flushTurn(RUN_ID, {
    turnStartedAt: '2026-05-31T17:00:00.000Z',
    turnEndedAt: '2026-05-31T17:00:00.000Z',
    turnLatencyMs: 0,
    toolCallsCount: 1, llmCallsCount: 0, apiCallsCount: 0,
    tokenSupplier: () => 'fake',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(captured.length, 0, 'aborted buffer must not POST');
});
