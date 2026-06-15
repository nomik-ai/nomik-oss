#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE P7 — anthropic.cost_card contract tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  costCardAction, anthropicActions,
} from '../../src/modules/connectors/adapters/anthropic/actions';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const ctx = (creds?: unknown): ConnectorActionContext => ({
  bindingId: 'b', workspaceId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  credential: creds ?? { apiKey: 'sk-ant-fake' },
});

test('anthropicActions: exports cost_card only (LLMs have no agent-callable actions)', () => {
  assert.equal(anthropicActions.length, 1);
  assert.equal(anthropicActions[0]!.name, 'cost_card');
});

test('cost_card: happy path with default period (24h) → widget with two card.metric blocks', async () => {
  const out = await costCardAction.handler({}, ctx());
  const data = out.data as { period: string; isLive: boolean };
  assert.equal(data.period, '24h');
  assert.equal(data.isLive, false, 'v1 ships static; live numbers wire with WS3 ledger');

  const widget = out.widget as { schema: string; source: { connector: string; ref: string }; blocks: Array<{ type: string; label?: string; text?: string }> };
  assert.equal(widget.schema, 'nomik.widget.v1');
  assert.equal(widget.source.connector, 'anthropic');
  assert.equal(widget.source.ref, 'cost_card.24h');

  // Two metric blocks (Spend + Tokens) — both with placeholder values for v1.
  const metrics = widget.blocks.filter((b) => b.type === 'card.metric');
  assert.equal(metrics.length, 2);
  assert.equal(metrics[0]!.label, 'Spend');
  assert.equal(metrics[1]!.label, 'Tokens');

  // Header carries the period.
  const header = widget.blocks.find((b) => b.type === 'header');
  assert.match(header?.text ?? '', /last 24h/);
});

test('cost_card: 7d period flows through to widget ref + header', async () => {
  const out = await costCardAction.handler({ period: '7d' }, ctx());
  const widget = out.widget as { source: { ref: string }; blocks: Array<{ type: string; text?: string }> };
  assert.equal(widget.source.ref, 'cost_card.7d');
  const header = widget.blocks.find((b) => b.type === 'header');
  assert.match(header?.text ?? '', /last 7d/);
});

test('cost_card: 30d period flows through to widget ref + header', async () => {
  const out = await costCardAction.handler({ period: '30d' }, ctx());
  const widget = out.widget as { source: { ref: string } };
  assert.equal(widget.source.ref, 'cost_card.30d');
});

test('cost_card: missing apiKey credential → throws', async () => {
  await assert.rejects(
    () => costCardAction.handler({}, ctx({})),
    /missing apiKey/,
  );
});

test('cost_card: string credential (legacy raw-key shape) → works', async () => {
  const out = await costCardAction.handler({}, ctx('sk-ant-raw-string'));
  const data = out.data as { period: string };
  assert.equal(data.period, '24h');
});

test('cost_card: inputSchema accepts empty input (period optional)', () => {
  const r = costCardAction.inputSchema.safeParse({});
  assert.equal(r.success, true);
});

test('cost_card: inputSchema rejects unknown period', () => {
  const r = costCardAction.inputSchema.safeParse({ period: 'all-time' });
  assert.equal(r.success, false);
});

test('cost_card: context block surfaces the cache-effective rate explainer', async () => {
  const out = await costCardAction.handler({}, ctx());
  const widget = out.widget as { blocks: Array<{ type: string; elements?: Array<{ kind: string; text: string }> }> };
  const context = widget.blocks.find((b) => b.type === 'context');
  assert.ok(context);
  const text = (context!.elements ?? []).map((e) => e.text).join(' ');
  assert.match(text, /90%/);
  assert.match(text, /MTok/);
});
