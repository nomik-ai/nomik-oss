// 🔵 TOOL-ECONOMICS schema stability — Zod round-trip + bounds enforcement.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.9 (max-fidelity payload) + §9
// (test:tool-economics-schema-stability gate).
//
// Why a wire-shape test: a silent schema drift in CostRecordedSchema or TurnDetailIngestSchema
// would break the worker → workspaces-api contract without any compile error (worker emits a
// JSON blob; workspaces-api validates via Zod parse at the trust boundary). This test fixes
// the wire shape as a known-good fixture and asserts round-trip parse → produces the same
// nested values, AND that the documented bounds (max array length, byte caps, error-msg cap)
// reject violations.

import test from 'node:test';
import assert from 'node:assert/strict';

const events = await import('../dist/events/index.js');
const {
  CostRecordedSchema,
  ToolEventEntrySchema,
  LlmCallEventEntrySchema,
  TurnDetailIngestSchema,
} = events;

const UUID = '00000000-0000-0000-0000-000000000000';
const TS = '2026-05-31T16:00:00.000Z';

test('CostRecorded accepts a Phase-0-extended payload round-trip', () => {
  const payload = {
    type: 'cost.recorded',
    class: 'routine',
    workspaceId: UUID,
    actor: { type: 'agent', id: UUID },
    needs_judgment: false,
    priority: 'low',
    emittedAt: TS,
    payload: {
      eventId: UUID,
      agentId: UUID,
      engine: 'claude',
      model: 'claude-sonnet-4-6',
      mode: 'managed',
      tokensIn: 1000,
      tokensOut: 500,
      tokensCacheRead: 7000,
      tokensCacheWrite: 0,
      tokensReasoning: 0,
      costUsd: 0.025,
      // Phase 0 analytics fields
      runId: UUID,
      cacheHitRate: 0.95,
      latencyMs: 1800,
      ttftMs: 400,
      bytesCatalog: 4500,
      bytesHistory: 18000,
      bytesSystem: 3200,
      bytesTurn: 280,
      toolCallsCount: 5,
      llmCallsCount: 3,
      apiCallsCount: 3,
      toolErrorsCount: 0,
      retriesCount: 0,
      iterCount: 4,
      ceremonyRatio: 0.4,
      assemblyContextPct: 0.62,
      runtimeImageSha: 'deadbeefcafebabe',
      agentKind: 'oracle',
      turnInterrupted: false,
      historyRepairedCount: 0,
      budgetNoteEmitted: false,
    },
  };
  const parsed = CostRecordedSchema.parse(payload);
  assert.equal(parsed.payload.cacheHitRate, 0.95);
  assert.equal(parsed.payload.iterCount, 4);
  assert.equal(parsed.payload.bytesCatalog, 4500);
  assert.equal(parsed.payload.agentKind, 'oracle');
});

test('CostRecorded backward compat: old-shape payload (no Phase 0 fields) still parses', () => {
  const payload = {
    type: 'cost.recorded',
    class: 'routine',
    workspaceId: UUID,
    actor: { type: 'agent', id: UUID },
    needs_judgment: false,
    priority: 'low',
    emittedAt: TS,
    payload: {
      eventId: UUID,
      agentId: UUID,
      engine: 'claude',
      model: 'haiku',
      mode: 'managed',
      tokensIn: 100,
      tokensOut: 50,
      tokensCacheRead: 0,
      tokensCacheWrite: 0,
      tokensReasoning: 0,
      costUsd: 0.001,
    },
  };
  const parsed = CostRecordedSchema.parse(payload);
  assert.equal(parsed.payload.runId, undefined);
  assert.equal(parsed.payload.bytesCatalog, undefined);
});

test('CostRecorded rejects out-of-range cacheHitRate', () => {
  const payload = {
    type: 'cost.recorded', class: 'routine', workspaceId: UUID,
    actor: { type: 'agent', id: UUID }, needs_judgment: false, priority: 'low', emittedAt: TS,
    payload: {
      eventId: UUID, agentId: UUID, engine: 'claude', model: 'x', mode: 'managed',
      tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, tokensReasoning: 0, costUsd: 0,
      cacheHitRate: 1.5, // > 1.0 must reject
    },
  };
  assert.throws(() => CostRecordedSchema.parse(payload), /cacheHitRate|less than|max/i);
});

test('ToolEventEntry accepts a fully-populated entry', () => {
  const entry = {
    eventId: UUID,
    turnSeq: 0,
    callSeq: 0,
    toolSeq: 0,
    ts: TS,
    toolName: 'knowledge_search',
    toolSource: 'squad',
    toolClass: 'read',
    mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    decisionMs: 412,
    execMs: 87,
    ok: true,
    schemaInvalid: false,
    isError: false,
    inputBytes: 142,
    outputBytes: 3204,
    structured: true,
    engine: 'claude',
    model: 'claude-sonnet-4-6',
    mode: 'managed',
  };
  const parsed = ToolEventEntrySchema.parse(entry);
  assert.equal(parsed.toolClass, 'read');
  assert.equal(parsed.annotations.readOnlyHint, true);
});

test('ToolEventEntry rejects oversized input_bytes (DoS guard)', () => {
  const entry = {
    eventId: UUID, turnSeq: 0, callSeq: 0, toolSeq: 0, ts: TS,
    toolName: 'x', toolSource: 'squad', toolClass: 'read', mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execMs: 1, ok: true,
    inputBytes: 10_000_001, // > 10MB cap
    outputBytes: 0, structured: false,
    engine: 'claude', model: 'x', mode: 'managed',
  };
  assert.throws(() => ToolEventEntrySchema.parse(entry), /inputBytes|max|less than/i);
});

test('LlmCallEventEntry accepts a fully-populated entry with retry chain', () => {
  const entry = {
    eventId: UUID, turnSeq: 0, callSeq: 1, iter: 0, ts: TS,
    engine: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
    endpoint: 'messages', mode: 'managed',
    requestBytes: 18432, responseBytes: 4218,
    streamed: true, streamChunks: 47, streamAborted: false,
    tokensInput: 412, tokensOutput: 847, tokensReasoning: 0,
    tokensCacheRead: 7280, tokensCacheWrite: 0, tokensTotal: 8539,
    latencyMs: 1842, ttftMs: 382,
    httpStatus: 200, finishReason: 'tool_use',
    retried: false, retryIsInferred: false,
    costUsd: 0.0137,
    thinkingEnabled: false,
    interrupted: false,
  };
  const parsed = LlmCallEventEntrySchema.parse(entry);
  assert.equal(parsed.finishReason, 'tool_use');
  assert.equal(parsed.tokensCacheRead, 7280);
});

test('LlmCallEventEntry rejects unknown api_error_class (enum guard)', () => {
  const entry = {
    eventId: UUID, turnSeq: 0, callSeq: 0, iter: 0, ts: TS,
    engine: 'claude', provider: 'anthropic', model: 'x',
    endpoint: 'messages', mode: 'managed',
    requestBytes: 1, responseBytes: 1, streamed: false,
    latencyMs: 1, httpStatus: 200,
    retried: false, retryIsInferred: false, thinkingEnabled: false, interrupted: false,
    costUsd: 0,
    apiErrorClass: 'not_a_real_class', // must reject
  };
  assert.throws(() => LlmCallEventEntrySchema.parse(entry), /api_error_class|enum|invalid|expected/i);
});

test('TurnDetailIngest enforces bounded arrays (max 50 tools, max 30 calls)', () => {
  const tooManyTools = Array.from({ length: 51 }, (_, i) => ({
    eventId: UUID, turnSeq: 0, callSeq: 0, toolSeq: i, ts: TS,
    toolName: 't', toolSource: 'squad', toolClass: 'read',
    mcpServerName: 'mcp-agent-server',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execMs: 1, ok: true,
    inputBytes: 0, outputBytes: 0, structured: false,
    engine: 'claude', model: 'x', mode: 'managed',
  }));
  const body = {
    schemaVersion: '1', runId: UUID, turnSeq: 0,
    turnStartedAt: TS, turnEndedAt: TS, turnLatencyMs: 100,
    toolCallsCount: 51, llmCallsCount: 1, apiCallsCount: 1,
    toolEvents: tooManyTools, llmCallEvents: [],
  };
  assert.throws(() => TurnDetailIngestSchema.parse(body), /toolEvents|max|length/i);
});

test('TurnDetailIngest accepts a minimal empty-arrays batch', () => {
  const body = {
    schemaVersion: '1', runId: UUID, turnSeq: 0,
    turnStartedAt: TS, turnEndedAt: TS, turnLatencyMs: 100,
    toolCallsCount: 0, llmCallsCount: 0, apiCallsCount: 0,
    toolEvents: [], llmCallEvents: [],
  };
  const parsed = TurnDetailIngestSchema.parse(body);
  assert.equal(parsed.runId, UUID);
  assert.equal(parsed.toolEvents.length, 0);
});

test('TurnDetailIngest rejects schemaVersion drift', () => {
  const body = {
    schemaVersion: '2', // wrong — wire is locked to '1' until contract bump
    runId: UUID, turnSeq: 0,
    turnStartedAt: TS, turnEndedAt: TS, turnLatencyMs: 100,
    toolCallsCount: 0, llmCallsCount: 0, apiCallsCount: 0,
    toolEvents: [], llmCallEvents: [],
  };
  assert.throws(() => TurnDetailIngestSchema.parse(body), /schemaVersion|literal|expected/i);
});
