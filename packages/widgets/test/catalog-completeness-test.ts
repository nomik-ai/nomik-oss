#!/usr/bin/env tsx
// AGENT-TOOL-PLANE.md §12 Phase 14a — widget catalog CI gate.
//
// Enforces D-WIDG-5: every `card.*` kind in BlockSchema must either live in
// the catalog (renderer for mode-1 agent-mediated emission) OR be explicitly
// listed in MODE_2_ONLY (side-effect cards never derived from tool
// structuredContent). Adding a new card kind without picking a side fails CI.
//
// Run via: pnpm --filter @nomik/widgets run test:widget-catalog-completeness

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { BlockSchema, BlockKitDocSchema, WIDGET_SCHEMA } from '../src/types';
import { WIDGET_RENDERERS, MODE_2_ONLY, CATALOG_KINDS, SURFACE_DEFAULTS, resolveWidgetSurface } from '../src/catalog';

// ── Discover all card kinds from the schema ────────────────────────────────

/** Walk BlockSchema (a discriminated union on `type`) and collect every
 *  literal value of the `type` field that starts with `card.`. */
function discoverCardKinds(): Set<string> {
  const out = new Set<string>();
  const union = (BlockSchema as unknown as { options?: unknown[] }).options;
  if (!Array.isArray(union)) {
    throw new Error('BlockSchema is not a discriminatedUnion — schema shape drift?');
  }
  for (const opt of union) {
    const shape = (opt as { shape?: { type?: unknown } }).shape;
    const t = shape?.type;
    if (t && t instanceof z.ZodLiteral) {
      const v = (t as z.ZodLiteral<string>).value;
      if (typeof v === 'string' && v.startsWith('card.')) out.add(v);
    }
  }
  return out;
}

/** Walk BlockSchema and collect EVERY literal `type` value (not just card.*). */
function discoverAllKinds(): Set<string> {
  const out = new Set<string>();
  const union = (BlockSchema as unknown as { options?: unknown[] }).options;
  if (!Array.isArray(union)) throw new Error('BlockSchema is not a discriminatedUnion — schema shape drift?');
  for (const opt of union) {
    const t = (opt as { shape?: { type?: unknown } }).shape?.type;
    if (t instanceof z.ZodLiteral) {
      const v = (t as z.ZodLiteral<string>).value;
      if (typeof v === 'string') out.add(v);
    }
  }
  return out;
}

// ── Tests ──────────────────────────────────────────────────────────────────

test('catalog: every card.* kind is either in WIDGET_RENDERERS or MODE_2_ONLY', () => {
  const allCards = discoverCardKinds();
  assert.ok(allCards.size > 0, 'expected at least one card.* kind in BlockSchema');
  const unclaimed: string[] = [];
  for (const kind of allCards) {
    const inCatalog = CATALOG_KINDS.has(kind);
    const inMode2 = MODE_2_ONLY.has(kind);
    if (!inCatalog && !inMode2) unclaimed.push(kind);
  }
  if (unclaimed.length) {
    assert.fail(
      `unclaimed card kinds (add a renderer in catalog.ts or list in MODE_2_ONLY):\n` +
        unclaimed.map((k) => `  - ${k}`).join('\n'),
    );
  }
});

test('catalog: no kind is both in WIDGET_RENDERERS and MODE_2_ONLY', () => {
  const overlap: string[] = [];
  for (const k of CATALOG_KINDS) {
    if (MODE_2_ONLY.has(k)) overlap.push(k);
  }
  if (overlap.length) {
    assert.fail(
      `kinds claimed by BOTH the catalog AND MODE_2_ONLY (pick one):\n` +
        overlap.map((k) => `  - ${k}`).join('\n'),
    );
  }
});

test('catalog: every WIDGET_RENDERERS key corresponds to a card.* kind in BlockSchema', () => {
  const allCards = discoverCardKinds();
  const orphans: string[] = [];
  for (const k of CATALOG_KINDS) {
    if (!allCards.has(k)) orphans.push(k);
  }
  if (orphans.length) {
    assert.fail(
      `catalog has renderers for kinds NOT in BlockSchema:\n` +
        orphans.map((k) => `  - ${k}`).join('\n'),
    );
  }
});

test('catalog: every MODE_2_ONLY kind corresponds to a card.* kind in BlockSchema', () => {
  const allCards = discoverCardKinds();
  const orphans: string[] = [];
  for (const k of MODE_2_ONLY) {
    if (!allCards.has(k)) orphans.push(k);
  }
  if (orphans.length) {
    assert.fail(
      `MODE_2_ONLY references kinds NOT in BlockSchema:\n` +
        orphans.map((k) => `  - ${k}`).join('\n'),
    );
  }
});

// ── Surface routing (§6.2) ──────────────────────────────────────────────────

test('surface: every SURFACE_DEFAULTS key is a real block kind in BlockSchema', () => {
  const allKinds = discoverAllKinds();
  const orphans = Object.keys(SURFACE_DEFAULTS).filter((k) => !allKinds.has(k));
  if (orphans.length) {
    assert.fail(
      `SURFACE_DEFAULTS references kinds NOT in BlockSchema (schema drift?):\n` +
        orphans.map((k) => `  - ${k}`).join('\n'),
    );
  }
});

test('surface: SURFACE_DEFAULTS only lists non-inline kinds (inline is the implicit default)', () => {
  const inlineEntries = Object.entries(SURFACE_DEFAULTS).filter(([, v]) => v === 'inline');
  assert.equal(inlineEntries.length, 0, `inline kinds should be omitted, not listed: ${inlineEntries.map(([k]) => k).join(', ')}`);
});

test('surface: resolveWidgetSurface honours the §6.2 precedence chain', () => {
  // user override wins over everything
  assert.equal(resolveWidgetSurface({ display: 'inline' }, 'chart', 'full'), 'full');
  // then the doc's own display
  assert.equal(resolveWidgetSurface({ display: 'full' }, 'chart', undefined), 'full');
  // then the per-kind default
  assert.equal(resolveWidgetSurface({}, 'chart', undefined), 'panel');
  assert.equal(resolveWidgetSurface(undefined, 'graph', undefined), 'panel');
  // then 'inline' for an unlisted kind / no signal at all
  assert.equal(resolveWidgetSurface({}, 'table', undefined), 'inline');
  assert.equal(resolveWidgetSurface(null, undefined, undefined), 'inline');
});

test('catalog: card.profile renderer produces a valid BlockKitDoc from agent_describe payload', () => {
  const render = WIDGET_RENDERERS['card.profile'];
  assert.ok(render, 'card.profile renderer must be registered');
  const doc = render({
    id: 'a-oracle-abc',
    alias: 'Nomik',
    kind: 'oracle',
    persona: 'Coordinates the team, oracles capabilities, and routes work to specialists.',
    status: 'active',
  });
  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.source.app, 'agent-describe');
  assert.equal(doc.source.ref, 'a-oracle-abc');
  assert.equal(doc.blocks.length, 1);
  const block = doc.blocks[0];
  assert.equal(block.type, 'card.profile');
  if (block.type !== 'card.profile') throw new Error('unreachable');
  assert.equal(block.name, 'Nomik');
  assert.equal(block.kind, 'oracle');
  assert.equal(block.tagline, 'active');
  // Round-trip through the full doc schema — catches any shape drift.
  const parsed = BlockKitDocSchema.safeParse(doc);
  assert.ok(parsed.success, `BlockKitDocSchema rejected: ${parsed.error?.message}`);
});

test('catalog: card.profile renderer rejects malformed payload', () => {
  const render = WIDGET_RENDERERS['card.profile'];
  assert.throws(() => render({}), /payload must include/);
  assert.throws(() => render(null), /payload must include/);
  assert.throws(() => render({ alias: 'x' }), /payload must include/);
});

// ── Phase 14b — tool-payload contract tests ─────────────────────────────────
//
// Each fixture below is a representative `structuredContent` payload as emitted
// by one of the 7 read-heavy tools in `mcp-agent-server/src/index.ts`. The test
// asserts the catalog renderer keyed on `payload.widgetHint.kind` accepts that
// payload AND that the result round-trips through BlockKitDocSchema. If a tool
// changes its structuredContent shape without updating the items[]/title/body
// projection, this gate fails BEFORE the broken widget hits production.

function rendered(payload: { widgetHint: { kind: string; ref?: string } } & Record<string, unknown>) {
  const render = WIDGET_RENDERERS[payload.widgetHint.kind];
  assert.ok(render, `no catalog renderer for widgetHint.kind="${payload.widgetHint.kind}"`);
  const doc = render(payload);
  const parsed = BlockKitDocSchema.safeParse(doc);
  assert.ok(parsed.success, `BlockKitDocSchema rejected: ${parsed.error?.message}`);
  return parsed.data;
}

test('tool contract: board_task_list payload renders to card.list', () => {
  const doc = rendered({
    count: 2,
    shown: 2,
    tasks: [
      { id: 't1', title: 'Refactor auth', state: 'in_progress', priority: 1 },
      { id: 't2', title: 'Write spec', state: 'todo' },
    ],
    widgetHint: { kind: 'card.list' },
    title: 'Board (2/2)',
    items: [
      { title: 'Refactor auth', subtitle: 't1 · in_progress', rightText: '@nomik · P1' },
      { title: 'Write spec', subtitle: 't2 · todo', rightText: 'UNCLAIMED' },
    ],
  });
  assert.equal(doc.blocks[0].type, 'card.list');
});

test('tool contract: board_task_get payload renders to card.summary', () => {
  const doc = rendered({
    id: 't1', state: 'in_progress', title: 'Refactor auth', details: 'JWT to PASETO',
    widgetHint: { kind: 'card.summary', ref: 't1' },
    body: 't1 [in_progress] "Refactor auth"\ndetails: JWT to PASETO',
    footer: 'in_progress · @nomik · P1',
  });
  assert.equal(doc.blocks[0].type, 'card.summary');
});

test('tool contract: agent_describe payload renders to card.profile', () => {
  const doc = rendered({
    id: 'a-oracle-abc',
    alias: 'Nomik',
    kind: 'oracle',
    status: 'active',
    persona: 'Coordinates the team.',
    eagerTools: ['agent_list', 'board_task_create'],
    deferredTools: ['kb_search'],
    widgetHint: { kind: 'card.profile', ref: 'a-oracle-abc' },
  });
  const block = doc.blocks[0];
  assert.equal(block.type, 'card.profile');
  if (block.type !== 'card.profile') throw new Error('unreachable');
  assert.equal(block.name, 'Nomik');
});

test('tool contract: connector_list payload renders to card.list', () => {
  const doc = rendered({
    count: 1,
    total: 32,
    connectors: [{ kind: 'github', displayName: 'GitHub', authModes: ['oauth'], configured: true, inbound: false }],
    widgetHint: { kind: 'card.list' },
    title: 'Connector catalog (1/32)',
    items: [{ title: 'GitHub', subtitle: 'github · oauth', rightText: 'configured' }],
  });
  assert.equal(doc.blocks[0].type, 'card.list');
});

test('tool contract: workflow_list payload renders to card.list', () => {
  const doc = rendered({
    count: 1,
    workflows: [{ id: 'wf_x', currentVersion: 2, name: 'Nightly digest', triggerKind: 'cron', authorKind: 'human', authorId: 'u-1' }],
    widgetHint: { kind: 'card.list' },
    title: 'Workflows (1)',
    items: [{ title: 'Nightly digest', subtitle: 'wf_x · v2 · trigger:cron', rightText: 'human:u-1' }],
  });
  assert.equal(doc.blocks[0].type, 'card.list');
});

test('tool contract: workflow_run_inspect payload renders to card.summary', () => {
  const doc = rendered({
    run: { id: 'r-1', status: 'success', costUsdCents: 42, completedAt: '2026-05-31T00:00:00Z' },
    steps: [{ stepId: 's1', kind: 'connector_action', status: 'success' }],
    widgetHint: { kind: 'card.summary', ref: 'r-1' },
    title: 'Run r-1',
    body: '  s1 [connector_action] success (done)',
    footer: 'success · 42¢ · 1 step',
  });
  assert.equal(doc.blocks[0].type, 'card.summary');
});

test('tool contract: knowledge_search payload renders to card.list', () => {
  const doc = rendered({
    scope: 'shared',
    query: 'auth',
    count: 1,
    hits: [{ item: { id: 'k1', scope: 'team', type: 'skill', title: 'JWT verify', body: '' }, score: 0.87 }],
    widgetHint: { kind: 'card.list' },
    title: 'Knowledge — "auth" (1)',
    items: [{ title: 'JWT verify', subtitle: 'team/skill · id:k1', rightText: '0.87' }],
  });
  assert.equal(doc.blocks[0].type, 'card.list');
});
