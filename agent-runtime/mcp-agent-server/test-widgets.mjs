#!/usr/bin/env node
// widgets.js contract test — locks BlockKitDoc shape for the 4 widget builders.
//
// Per D-WARD-3 the connector catalog is fetched from workspaces-api at boot,
// not mirrored here — so this test no longer validates kind/displayName/mode
// triples (those live in services/workspaces-api tests). It validates the
// PURE SHAPE the builder emits given correct inputs.
//
// Run: node test-widgets.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WIDGET_SCHEMA,
  DISMISS_PATH,
  buildStartConnectPath,
  buildSuggestConnectorWidget,
  buildApprovalWidget,
  buildModeOneWidget,
  buildElicitWidget,
  buildAgentWidget,
  applyWidgetUpdate,
} from './widgets.js';

const FIXED_WORKSPACE = '00000000-0000-4000-8000-000000000001';
const FIXED_REF = 'suggest_connector.test-fixed';

// ── buildStartConnectPath ──────────────────────────────────────────────────

test('buildStartConnectPath: oauth → /oauth/start', () => {
  const p = buildStartConnectPath('github', FIXED_WORKSPACE, 'oauth');
  assert.equal(p, `/v1/workspaces/${FIXED_WORKSPACE}/connectors/github/oauth/start`);
});

test('buildStartConnectPath: api_key → /connections', () => {
  const p = buildStartConnectPath('anthropic', FIXED_WORKSPACE, 'api_key');
  assert.equal(p, `/v1/workspaces/${FIXED_WORKSPACE}/connectors/anthropic/connections`);
});

// ── buildSuggestConnectorWidget — input validation ─────────────────────────

const VALID = {
  kind: 'github',
  displayName: 'GitHub',
  defaultMode: 'oauth',
  reason: 'CFO needs to read repo data.',
  workspaceId: FIXED_WORKSPACE,
};

test('builder: missing kind throws', () => {
  assert.throws(() => buildSuggestConnectorWidget({ ...VALID, kind: '' }), /kind/);
});

test('builder: missing displayName throws', () => {
  assert.throws(() => buildSuggestConnectorWidget({ ...VALID, displayName: '' }), /displayName/);
});

test('builder: invalid defaultMode throws', () => {
  assert.throws(() => buildSuggestConnectorWidget({ ...VALID, defaultMode: 'bogus' }), /defaultMode/);
});

test('builder: missing reason throws', () => {
  assert.throws(() => buildSuggestConnectorWidget({ ...VALID, reason: '' }), /reason/);
});

test('builder: missing workspaceId throws', () => {
  assert.throws(() => buildSuggestConnectorWidget({ ...VALID, workspaceId: '' }), /workspaceId/);
});

// ── Doc-shape invariants per @nomik/widgets v1 ─────────────────────────────

test('builder: oauth kind produces a valid card.connect BlockKitDoc', () => {
  const doc = buildSuggestConnectorWidget(VALID, { ref: FIXED_REF });

  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.source.connector, 'github');
  assert.equal(doc.source.ref, FIXED_REF);

  assert.equal(doc.blocks.length, 1);
  const block = doc.blocks[0];
  assert.equal(block.type, 'card.connect');
  assert.equal(block.connector, 'github');
  assert.equal(block.displayName, 'GitHub');
  assert.equal(block.reason, 'CFO needs to read repo data.');

  assert.equal(block.cta.action_id, 'start_connect');
  assert.equal(block.cta.label, 'Connect GitHub');
  assert.equal(block.cta.mode, 'oauth');

  assert.deepEqual(block.alt_cta, { action_id: 'dismiss', label: 'Not now' });

  assert.equal(doc.actions.start_connect.method, 'POST');
  assert.equal(doc.actions.start_connect.path, `/v1/workspaces/${FIXED_WORKSPACE}/connectors/github/oauth/start`);
  assert.deepEqual(doc.actions.dismiss, { method: 'POST', path: DISMISS_PATH });
});

test('builder: api_key kind routes start_connect to /connections', () => {
  const doc = buildSuggestConnectorWidget(
    { ...VALID, kind: 'anthropic', displayName: 'Anthropic Claude', defaultMode: 'api_key' },
    { ref: FIXED_REF },
  );
  assert.equal(doc.blocks[0].cta.mode, 'api_key');
  assert.equal(doc.actions.start_connect.path, `/v1/workspaces/${FIXED_WORKSPACE}/connectors/anthropic/connections`);
});

test('builder: reason is trimmed (no leading/trailing whitespace)', () => {
  const doc = buildSuggestConnectorWidget({ ...VALID, reason: '  needs a PR  ' }, { ref: FIXED_REF });
  assert.equal(doc.blocks[0].reason, 'needs a PR');
});

test('builder: missing opts.ref generates a unique time-based ref', () => {
  const a = buildSuggestConnectorWidget(VALID);
  const b = buildSuggestConnectorWidget(VALID);
  assert.ok(a.source.ref.startsWith('suggest_connector.'), `unexpected ref: ${a.source.ref}`);
  assert.notEqual(a.source.ref, b.source.ref);
});

// ── buildApprovalWidget ────────────────────────────────────────────────────

test('approval: produces a valid card.approval BlockKitDoc', () => {
  const doc = buildApprovalWidget({ id: 'apr.123', action: 'send_email', details: 'to ceo@acme.com' });
  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.blocks[0].type, 'card.approval');
  assert.equal(doc.blocks[0].approval_id, 'apr.123');
  assert.equal(doc.blocks[0].approve_action_id, 'approve.apr.123');
  assert.equal(doc.blocks[0].deny_action_id, 'deny.apr.123');
});

test('approval: defaults to the runtime-api resolve path (back-compat)', () => {
  const doc = buildApprovalWidget({ id: 'apr.1', action: 'x' });
  assert.equal(doc.actions['approve.apr.1'].path, '/api/sandbox/approvals/apr.1/resolve');
  assert.equal(doc.actions['deny.apr.1'].path, '/api/sandbox/approvals/apr.1/resolve');
  // No structured fields when omitted.
  assert.equal(doc.blocks[0].risk_category, undefined);
});

test('approval: connector hold carries structured fields + points at the workspaces-api gate path', () => {
  // ACTION-APPROVAL-GATE.md P3 — a held connector action.
  const doc = buildApprovalWidget(
    { id: 'a-7', action: 'github.api', risk_category: 'release', gate_level: 'approval', evidence_summary: 'held for release approval' },
    { resolveBase: '/v1/workspaces/ws-1/approvals' },
  );
  assert.equal(doc.blocks[0].risk_category, 'release');
  assert.equal(doc.blocks[0].gate_level, 'approval');
  assert.equal(doc.blocks[0].evidence_summary, 'held for release approval');
  assert.equal(doc.actions['approve.a-7'].path, '/v1/workspaces/ws-1/approvals/a-7/resolve');
  assert.equal(doc.actions['deny.a-7'].path, '/v1/workspaces/ws-1/approvals/a-7/resolve');
});

// ── buildModeOneWidget (Phase 14c — AGENT-TOOL-PLANE.md §12) ────────────────

test('buildModeOneWidget: card.list — spreads payload + strips widgetHint', () => {
  const doc = buildModeOneWidget(
    { kind: 'card.list', ref: 'board-snapshot' },
    {
      widgetHint: { kind: 'card.list', ref: 'board-snapshot' },
      title: 'Board (2/2)',
      items: [
        { title: 'Refactor auth', subtitle: 't1 · in_progress' },
        { title: 'Write spec', subtitle: 't2 · todo' },
      ],
      // LLM-facing fields that should ride through silently (frontend Zod strips):
      count: 2,
      tasks: [{ id: 't1' }, { id: 't2' }],
    },
  );
  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.source.app, 'tool-list');
  assert.equal(doc.source.ref, 'board-snapshot');
  assert.equal(doc.blocks.length, 1);
  assert.equal(doc.blocks[0].type, 'card.list');
  assert.equal(doc.blocks[0].title, 'Board (2/2)');
  assert.equal(doc.blocks[0].items.length, 2);
  // widgetHint is stripped from the block (it was an envelope hint, not a field).
  assert.equal(doc.blocks[0].widgetHint, undefined);
});

test('buildModeOneWidget: card.summary — single block with title/body/footer', () => {
  const doc = buildModeOneWidget(
    { kind: 'card.summary', ref: 't-42' },
    {
      widgetHint: { kind: 'card.summary', ref: 't-42' },
      title: 'Task t-42',
      body: 'Refactor auth\ndetails: JWT to PASETO',
      footer: 'in_progress · @nomik',
      // LLM-only fields ride through:
      id: 't-42',
      state: 'in_progress',
    },
  );
  assert.equal(doc.source.app, 'tool-summary');
  assert.equal(doc.blocks[0].type, 'card.summary');
  assert.equal(doc.blocks[0].title, 'Task t-42');
  assert.equal(doc.blocks[0].body, 'Refactor auth\ndetails: JWT to PASETO');
});

test('buildModeOneWidget: card.profile — flat agent_describe shape', () => {
  const doc = buildModeOneWidget(
    { kind: 'card.profile', ref: 'a-oracle' },
    {
      widgetHint: { kind: 'card.profile', ref: 'a-oracle' },
      id: 'a-oracle',
      name: 'Nomik',
      alias: 'Nomik',
      kind: 'oracle',
      persona_summary: 'Coordinates the team.',
      tagline: 'active',
      // LLM-facing extras ride through:
      eagerTools: ['agent_list'],
      deferredTools: ['kb_search'],
    },
  );
  assert.equal(doc.source.app, 'tool-profile');
  assert.equal(doc.blocks[0].type, 'card.profile');
  assert.equal(doc.blocks[0].name, 'Nomik');
  assert.equal(doc.blocks[0].kind, 'oracle');
});

test('buildModeOneWidget: refuses mode-2-only kinds', () => {
  for (const kind of ['card.approval', 'card.connect', 'card.preview', 'card.workflow_diff', 'card.workflow_run']) {
    assert.throws(
      () => buildModeOneWidget({ kind }, { widgetHint: { kind }, dummy: true }),
      /mode-2-only/,
    );
  }
});

test('buildModeOneWidget: refuses non-card kinds', () => {
  assert.throws(() => buildModeOneWidget({ kind: 'button' }, {}), /must start with "card\."/);
  assert.throws(() => buildModeOneWidget({ kind: '' }, {}), /must start with "card\."/);
});

test('buildModeOneWidget: refuses missing widgetHint or payload', () => {
  assert.throws(() => buildModeOneWidget(null, { x: 1 }), /widgetHint required/);
  assert.throws(() => buildModeOneWidget({ kind: 'card.list' }, null), /payload required/);
});

// ── buildElicitWidget (Phase 15 — AGENT-TOOL-PLANE.md §13) ──────────────────

test('buildElicitWidget: text produces card.elicit with submit + skip action ids derived from askId', () => {
  const doc = buildElicitWidget({
    askId: 'a-7',
    question: 'Pick a name',
    inputType: 'text',
    defaultValue: 'email-digest',
  });
  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.source.app, 'ask_user');
  assert.equal(doc.source.ref, 'a-7');
  assert.equal(doc.blocks.length, 1);
  assert.equal(doc.blocks[0].type, 'card.elicit');
  assert.equal(doc.blocks[0].ask_id, 'a-7');
  assert.equal(doc.blocks[0].submit_action_id, 'ask_submit.a-7');
  assert.equal(doc.blocks[0].skip_action_id, 'ask_skip.a-7');
  assert.equal(doc.blocks[0].default_value, 'email-digest');
  assert.equal(doc.actions['ask_submit.a-7'].path, '/api/sandbox/asks/a-7/answer');
  assert.equal(doc.actions['ask_skip.a-7'].path, '/api/sandbox/asks/a-7/answer');
  // ASK-STATEFUL — the elicit card is a LIVING widget keyed by askId (doc-level id + live), so the
  // answer side can flip it to a durable answered state the FE restores on remount/reload.
  assert.equal(doc.id, 'a-7');
  assert.equal(doc.live, true);
});

test('buildElicitWidget: select carries options + defaultValue', () => {
  const doc = buildElicitWidget({
    askId: 'a-x',
    question: 'Choose tier',
    inputType: 'select',
    options: [{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }],
    defaultValue: 'pro',
  });
  assert.equal(doc.blocks[0].options.length, 2);
  assert.equal(doc.blocks[0].options[0].value, 'free');
  assert.equal(doc.blocks[0].default_value, 'pro');
});

test('buildElicitWidget: composite carries JSON Schema verbatim', () => {
  const schema = { properties: { name: { type: 'string' }, plan: { enum: ['free', 'pro'] } } };
  const doc = buildElicitWidget({
    askId: 'a-c',
    question: 'Configure',
    inputType: 'composite',
    schema,
  });
  assert.equal(doc.blocks[0].schema.properties.plan.enum[0], 'free');
});

test('buildElicitWidget: refuses invalid inputType', () => {
  assert.throws(
    () => buildElicitWidget({ askId: 'a-1', question: 'q', inputType: 'bad' }),
    /inputType must be one of/,
  );
});

test('buildElicitWidget: refuses missing askId/question', () => {
  assert.throws(() => buildElicitWidget({ inputType: 'text', question: 'q' }), /ask\.askId required/);
  assert.throws(() => buildElicitWidget({ askId: 'a-1', inputType: 'text' }), /ask\.question required/);
});

// ── W-4 — custom agent-authored living widgets ──────────────────────────────

test('buildAgentWidget: builds an addressable doc carrying the W-1 id + display', () => {
  const doc = buildAgentWidget({
    id: 'w-kpi-1',
    display: 'panel',
    blocks: [
      { type: 'markdown', markdown: '## MRR\n$1.02M' },
      { type: 'chart', chartType: 'line', categories: ['Jan', 'Feb'], series: [{ label: 'mrr', values: [0.9, 1.02] }] },
    ],
  });
  assert.equal(doc.schema, WIDGET_SCHEMA);
  assert.equal(doc.id, 'w-kpi-1');
  assert.equal(doc.display, 'panel');
  assert.equal(doc.blocks.length, 2);
  assert.equal(doc.source.ref, 'w-kpi-1');
});

test('buildAgentWidget: inline display is omitted (byte-parity with v1 docs)', () => {
  const doc = buildAgentWidget({ id: 'w-2', display: 'inline', blocks: [{ type: 'text', text: 'hi' }] });
  assert.equal('display' in doc, false);
});

test('buildAgentWidget: refuses missing id / empty blocks / malformed block', () => {
  assert.throws(() => buildAgentWidget({ blocks: [{ type: 'text', text: 'x' }] }), /id required/);
  assert.throws(() => buildAgentWidget({ id: 'w', blocks: [] }), /blocks required/);
  assert.throws(() => buildAgentWidget({ id: 'w', blocks: [{ text: 'no type' }] }), /string `type`/);
});

test('applyWidgetUpdate: replaces blocks in place, preserving id/display/source', () => {
  const orig = buildAgentWidget({ id: 'w-3', display: 'panel', blocks: [{ type: 'text', text: 'v1' }] });
  const next = applyWidgetUpdate(orig, [{ type: 'text', text: 'v2' }]);
  assert.equal(next.id, 'w-3');
  assert.equal(next.display, 'panel');
  assert.equal(next.source.ref, 'w-3');
  assert.equal(next.blocks[0].text, 'v2');
  assert.equal(orig.blocks[0].text, 'v1'); // original untouched (pure)
});

test('applyWidgetUpdate: refuses empty/malformed blocks', () => {
  const orig = buildAgentWidget({ id: 'w-4', blocks: [{ type: 'text', text: 'v1' }] });
  assert.throws(() => applyWidgetUpdate(orig, []), /blocks required/);
  assert.throws(() => applyWidgetUpdate(orig, [{ no: 'type' }]), /string `type`/);
});

// ── delta updates: patch (replace by index) + append (stream) ───────────────

test('applyWidgetUpdate: `blocks` object form is equivalent to the array form', () => {
  const orig = buildAgentWidget({ id: 'w-5', blocks: [{ type: 'text', text: 'a' }] });
  const next = applyWidgetUpdate(orig, { blocks: [{ type: 'text', text: 'b' }] });
  assert.equal(next.blocks.length, 1);
  assert.equal(next.blocks[0].text, 'b');
});

test('applyWidgetUpdate: `patch` replaces ONE block by index, leaving the rest intact', () => {
  const orig = buildAgentWidget({
    id: 'w-6',
    blocks: [
      { type: 'section', text: 'status: running' },
      { type: 'metric', label: 'rows', value: '0' },
      { type: 'text', text: 'footer' },
    ],
  });
  const next = applyWidgetUpdate(orig, { patch: [{ index: 1, block: { type: 'metric', label: 'rows', value: '500' } }] });
  assert.equal(next.blocks.length, 3);
  assert.equal(next.blocks[0].text, 'status: running'); // untouched
  assert.equal(next.blocks[1].value, '500');            // replaced
  assert.equal(next.blocks[2].text, 'footer');          // untouched
  assert.equal(orig.blocks[1].value, '0');              // original is pure
});

test('applyWidgetUpdate: `append` streams new blocks onto the end', () => {
  const orig = buildAgentWidget({ id: 'w-7', blocks: [{ type: 'text', text: 'row 1' }] });
  const next = applyWidgetUpdate(orig, { append: [{ type: 'text', text: 'row 2' }, { type: 'text', text: 'row 3' }] });
  assert.equal(next.blocks.length, 3);
  assert.deepEqual(next.blocks.map((b) => b.text), ['row 1', 'row 2', 'row 3']);
});

test('applyWidgetUpdate: `patch` + `append` compose in one call', () => {
  const orig = buildAgentWidget({ id: 'w-8', blocks: [{ type: 'section', text: 'running' }] });
  const next = applyWidgetUpdate(orig, {
    patch: [{ index: 0, block: { type: 'section', text: 'done' } }],
    append: [{ type: 'text', text: 'summary' }],
  });
  assert.equal(next.blocks[0].text, 'done');
  assert.equal(next.blocks[1].text, 'summary');
});

test('applyWidgetUpdate: rejects an out-of-range patch index + an empty update', () => {
  const orig = buildAgentWidget({ id: 'w-9', blocks: [{ type: 'text', text: 'only' }] });
  assert.throws(() => applyWidgetUpdate(orig, { patch: [{ index: 5, block: { type: 'text', text: 'x' } }] }), /out of range/);
  assert.throws(() => applyWidgetUpdate(orig, { patch: [{ index: 0, block: { no: 'type' } }] }), /string `type`/);
  assert.throws(() => applyWidgetUpdate(orig, {}), /provide `blocks`/);
});
