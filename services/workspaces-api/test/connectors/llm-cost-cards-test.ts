#!/usr/bin/env tsx
// WS-CONNECTORS P7 — LLM cost-card live aggregation tests.
//
// Covers the workspace.cost_event SQL aggregation when ctx.db is provided
// + the OpenAI/Google cost_card actions (which mirror the Anthropic
// pattern). Uses an in-memory db stub that mimics pg's QueryResult shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costCardAction as anthropicCostCard } from '../../src/modules/connectors/adapters/anthropic/actions';
import { openaiCostCardAction } from '../../src/modules/connectors/adapters/openai/actions';
import { googleCostCardAction } from '../../src/modules/connectors/adapters/google/actions';
import { costCardAction as deepseekCostCard } from '../../src/modules/connectors/adapters/deepseek/actions';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

interface CapturedQuery { sql: string; params: unknown[] }

function makeDbStub(rows: Array<Record<string, unknown>>): { db: ConnectorActionContext['db']; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = [];
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      return { rows };
    },
  };
  return { db, queries };
}

const ctxWith = (db: ConnectorActionContext['db'], apiKey = 'sk-fake'): ConnectorActionContext => ({
  bindingId: 'b', workspaceId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  credential: { apiKey }, db,
});
const ctxNoDb = (apiKey = 'sk-fake'): ConnectorActionContext => ({
  bindingId: 'b', workspaceId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  credential: { apiKey },
});

// ── Anthropic live-data path ───────────────────────────────────────────────

test('anthropic.cost_card: no db → static shape (isLive=false)', async () => {
  const out = await anthropicCostCard.handler({}, ctxNoDb());
  const data = out.data as { isLive: boolean; tokensInput?: number };
  assert.equal(data.isLive, false);
  assert.equal(data.tokensInput, undefined);
});

test('anthropic.cost_card: with db + rows → live numbers + queries claude engine', async () => {
  const { db, queries } = makeDbStub([{ tokens_input: '1000000', tokens_output: '500000', tokens_reasoning: '0', cost_usd: '4.50' }]);
  const out = await anthropicCostCard.handler({ period: '7d' }, ctxWith(db));
  const data = out.data as { isLive: boolean; tokensInput: number; tokensOutput: number; costUsd: number };
  assert.equal(data.isLive, true);
  assert.equal(data.tokensInput, 1_000_000);
  assert.equal(data.tokensOutput, 500_000);
  assert.equal(data.costUsd, 4.5);
  assert.equal(queries.length, 1);
  const q = queries[0]!;
  assert.match(q.sql, /workspace\.cost_event/);
  assert.match(q.sql, /SUM\(tokens_input\)/);
  // engine = 'claude' for Anthropic per the action declaration
  assert.equal(q.params[1], 'claude');
});

test('anthropic.cost_card: db returns zero rows → still isLive=true with zeros', async () => {
  // SQL aggregates COALESCE to 0; returned single row even when no data.
  const { db } = makeDbStub([{ tokens_input: 0, tokens_output: 0, tokens_reasoning: 0, cost_usd: 0 }]);
  const out = await anthropicCostCard.handler({}, ctxWith(db));
  const data = out.data as { isLive: boolean; costUsd: number };
  assert.equal(data.isLive, true);
  assert.equal(data.costUsd, 0);
});

test('anthropic.cost_card: 24h period → 24-hour window in SQL params[2]', async () => {
  const { db, queries } = makeDbStub([{}]);
  const before = Date.now();
  await anthropicCostCard.handler({ period: '24h' }, ctxWith(db));
  const sinceIso = queries[0]!.params[2] as string;
  const sinceMs = new Date(sinceIso).getTime();
  // The since-timestamp should be ~24h ago. Allow a 5s drift for test execution time.
  const expected = before - 24 * 3600 * 1000;
  assert.ok(Math.abs(sinceMs - expected) < 5000, `since drift: ${sinceMs - expected}ms`);
});

// ── OpenAI cost_card ───────────────────────────────────────────────────────

test('openai.cost_card: queries engine=openai', async () => {
  const { db, queries } = makeDbStub([{}]);
  await openaiCostCardAction.handler({}, ctxWith(db));
  assert.equal(queries[0]!.params[1], 'openai');
});

test('openai.cost_card: widget source.connector = openai', async () => {
  const out = await openaiCostCardAction.handler({}, ctxNoDb());
  const widget = out.widget as { source: { connector: string } };
  assert.equal(widget.source.connector, 'openai');
});

test('openai.cost_card: missing apiKey → throws', async () => {
  await assert.rejects(
    () => openaiCostCardAction.handler({}, { ...ctxNoDb(), credential: {} }),
    /missing apiKey/,
  );
});

// ── Google cost_card ───────────────────────────────────────────────────────

test('google.cost_card: queries engine=gemini', async () => {
  const { db, queries } = makeDbStub([{}]);
  await googleCostCardAction.handler({}, ctxWith(db));
  assert.equal(queries[0]!.params[1], 'gemini');
});

test('google.cost_card: widget source.connector = google', async () => {
  const out = await googleCostCardAction.handler({}, ctxNoDb());
  const widget = out.widget as { source: { connector: string } };
  assert.equal(widget.source.connector, 'google');
});

test('google.cost_card: header copy uses Google Gemini brand', async () => {
  const out = await googleCostCardAction.handler({}, ctxNoDb());
  const widget = out.widget as { blocks: Array<{ type: string; text?: string }> };
  const header = widget.blocks.find((b) => b.type === 'header');
  assert.match(header!.text!, /Google Gemini/);
});

// ── DeepSeek cost_card ───────────────────────────────────────────────────────
// DeepSeek runs THROUGH the claude engine (Anthropic-compat), so cost_event
// rows carry engine='claude' but model='deepseek-*'. The card MUST filter by
// model prefix, not engine, or it would conflate Anthropic + DeepSeek spend.

test('deepseek.cost_card: filters by model LIKE deepseek% (NOT engine=claude)', async () => {
  const { db, queries } = makeDbStub([{ tokens_input: '2000000', tokens_output: '300000', tokens_reasoning: '0', cost_usd: '0.36' }]);
  const out = await deepseekCostCard.handler({ period: '30d' }, ctxWith(db));
  const data = out.data as { isLive: boolean; tokensInput: number; costUsd: number };
  assert.equal(data.isLive, true);
  assert.equal(data.tokensInput, 2_000_000);
  assert.equal(data.costUsd, 0.36);
  const q = queries[0]!;
  // The model column is filtered, and the param is the deepseek prefix — not 'claude'.
  assert.match(q.sql, /model LIKE/);
  assert.equal(q.params[1], 'deepseek%');
});

test('deepseek.cost_card: widget source.connector = deepseek + DeepSeek header', async () => {
  const out = await deepseekCostCard.handler({}, ctxNoDb());
  const widget = out.widget as { source: { connector: string }; blocks: Array<{ type: string; text?: string }> };
  assert.equal(widget.source.connector, 'deepseek');
  const header = widget.blocks.find((b) => b.type === 'header');
  assert.match(header!.text!, /DeepSeek/);
});

test('deepseek.cost_card: missing apiKey → throws', async () => {
  await assert.rejects(
    () => deepseekCostCard.handler({}, { ...ctxNoDb(), credential: {} }),
    /missing apiKey/,
  );
});
