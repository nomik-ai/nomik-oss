#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — @nomik/widgets contract test.
//
// Locks the dialect contracts that every widget producer + consumer relies on.
// Run via: pnpm --filter @nomik/widgets run test:widgets
//
// Test framework: node:test (no jest dep) + a tiny renderToString helper via
// react-dom/server. We assert behavior at the document/schema level — not
// pixel-perfect DOM, which is fragile against design-token tweaks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { BlockKitRenderer } from '../src/renderer';
import { BlockKitDocSchema, type BlockKitDoc, WIDGET_SCHEMA } from '../src/types';
import {
  connectAnthropicCard,
  githubPRCard,
  anthropicCostCard,
  malformedDoc,
  stripeRefundConfirm,
  costByAgentTable,
  richContentDoc,
  dashboardDoc,
  embedDoc,
  htmlEmbedDoc,
  statusSummaryDoc,
  noticeReceiptDoc,
  graphDoc,
} from '../src/test-fixtures';

// ── Schema contracts ──────────────────────────────────────────────────────

test('schema: WIDGET_SCHEMA is stable v1 string', () => {
  assert.equal(WIDGET_SCHEMA, 'nomik.widget.v1');
});

test('schema: connectAnthropicCard fixture parses', () => {
  const r = BlockKitDocSchema.safeParse(connectAnthropicCard);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('schema: githubPRCard fixture parses (covers section accessory + button_group + confirm)', () => {
  const r = BlockKitDocSchema.safeParse(githubPRCard);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('schema: anthropicCostCard parses (covers card.metric + context)', () => {
  const r = BlockKitDocSchema.safeParse(anthropicCostCard);
  assert.ok(r.success);
});

test('schema: stripeRefundConfirm parses (covers input + confirm_action)', () => {
  const r = BlockKitDocSchema.safeParse(stripeRefundConfirm);
  assert.ok(r.success);
});

test('schema: costByAgentTable parses (covers the table block)', () => {
  const r = BlockKitDocSchema.safeParse(costByAgentTable);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('schema: W-1 addressability contract (id/display/bind/live) parses; display defaults undefined', () => {
  const addressable = { ...costByAgentTable, id: 'w-1', display: 'panel' as const, bind: { kind: 'goal', id: 'g-1' }, live: true };
  const r = BlockKitDocSchema.safeParse(addressable);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
  assert.equal(r.success && r.data.display, 'panel');
  // an existing doc with no display is byte-identical (undefined) — no behaviour change
  const plain = BlockKitDocSchema.safeParse(costByAgentTable);
  assert.ok(plain.success && plain.data.display === undefined);
});

test('schema: malformed doc rejected with descriptive error', () => {
  const r = BlockKitDocSchema.safeParse(malformedDoc);
  assert.ok(!r.success);
  // Sanity: zod should mention the missing `text` field on the header block.
  const msg = r.success ? '' : JSON.stringify(r.error.issues);
  assert.match(msg, /header|text/i);
});

// ── Renderer behavior ──────────────────────────────────────────────────────

test('renderer: emits all expected block class names for connectAnthropicCard', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: connectAnthropicCard }));
  assert.match(html, /widget-root/);
  assert.match(html, /widget-card-connect/);
  assert.match(html, /Anthropic Claude/);
  assert.match(html, /Connect Anthropic/);
  // data-widget-source carries the connector for chat-surface analytics.
  assert.match(html, /data-widget-source="anthropic"/);
});

test('renderer: githubPRCard renders header + section + divider + context + button group', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: githubPRCard }));
  assert.match(html, /widget-header/);
  assert.match(html, /widget-section/);
  assert.match(html, /widget-divider/);
  assert.match(html, /widget-context/);
  assert.match(html, /widget-button-group/);
  assert.match(html, /PR #1234/);
  // Confirm-shaped button — confirm dialog mounts on click, not on render,
  // so we only assert the button label is present, not the dialog itself.
  assert.match(html, /Close/);
});

test('renderer: costByAgentTable renders a semantic table with caption + scoped headers + cells', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: costByAgentTable }));
  assert.match(html, /widget-table/);
  assert.match(html, /<table/);
  assert.match(html, /scope="col"/);
  assert.match(html, /<caption/);
  assert.match(html, /Spend by agent/);  // header block
  assert.match(html, /AR Collections/);   // a row cell
  assert.match(html, /\$3\.18/);          // a numeric cell
});

test('schema: richContentDoc parses (markdown + file blocks)', () => {
  const r = BlockKitDocSchema.safeParse(richContentDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('renderer: markdown falls back to PLAIN text (no parsing); file renders a link card', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: richContentDoc }));
  // markdown fallback = plain text in widget-markdown (the raw # is escaped, not a heading)
  assert.match(html, /widget-markdown/);
  assert.match(html, /Q3 report/);
  assert.doesNotMatch(html, /<h1/);  // proves no markdown parsing in the engine
  // file = link card with href + name + a type badge + formatted size
  assert.match(html, /widget-file/);
  assert.match(html, /href="https:\/\/example\.com\/q3-summary\.pdf"/);
  assert.match(html, /q3-summary\.pdf/);
  assert.match(html, /PDF/);
  assert.match(html, /242 KB/);  // 248000 bytes
});

test('schema: dashboardDoc parses (chart + diagram blocks)', () => {
  const r = BlockKitDocSchema.safeParse(dashboardDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('renderer: chart falls back to an accessible data table; diagram falls back to code', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: dashboardDoc }));
  // chart fallback = a table with row-scoped categories + series headers + formatted values
  assert.match(html, /widget-chart/);
  assert.match(html, /scope="row"/);   // categories are row headers
  assert.match(html, /Oracle/);         // a series label
  assert.match(html, /\$1\.20/);        // a unit-formatted value (1.2 → $1.20)
  // diagram fallback = the source as code
  assert.match(html, /widget-diagram/);
  assert.match(html, /graph TD/);
});

test('schema: embedDoc parses (embed blocks with + without title/provider)', () => {
  const r = BlockKitDocSchema.safeParse(embedDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('schema: embed rejects a non-URL url (the fallback link is always safe)', () => {
  const bad = { schema: WIDGET_SCHEMA, source: { app: 'x' }, blocks: [{ type: 'embed', url: 'not a url' }] };
  const r = BlockKitDocSchema.safeParse(bad);
  assert.ok(!r.success);
});

test('renderer: embed falls back to a SAFE new-tab link card — never an iframe', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: embedDoc }));
  // a link card, opened safely in a new tab
  assert.match(html, /widget-embed/);
  assert.match(html, /href="https:\/\/www\.figma\.com\/board\/abc123\/Q3-plan"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /Q3 plan board/);   // the title label
  assert.match(html, /figma/);            // the provider badge
  // the second embed has no title → the card falls back to the URL host + a 'link' badge
  assert.match(html, /grafana\.example\.com/);
  assert.match(html, /link/);
  // the engine NEVER frames — no iframe in the pure fallback (no CSP surface)
  assert.doesNotMatch(html, /<iframe/);
});

test('schema: htmlEmbedDoc parses (inline agent-authored canvas — the escape hatch)', () => {
  const r = BlockKitDocSchema.safeParse(htmlEmbedDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('schema: statusSummaryDoc parses (card.status + card.summary fields — converged fences)', () => {
  const r = BlockKitDocSchema.safeParse(statusSummaryDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('renderer: an input block PRE-FILLS from `default` (agent hands the operator a draft)', () => {
  const doc = {
    schema: WIDGET_SCHEMA,
    source: { app: 'x' },
    blocks: [{ type: 'input', action_id: 'a', label: 'Name', default: 'Ada Lovelace' }],
  } as unknown as BlockKitDoc;
  assert.ok(BlockKitDocSchema.safeParse(doc).success);
  const html = renderToString(createElement(BlockKitRenderer, { doc }));
  assert.match(html, /value="Ada Lovelace"/); // the control renders pre-filled, not empty
});

test('renderer: card.status renders rows with semantic dot tones + labels', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: statusSummaryDoc }));
  assert.match(html, /widget-card-status/);
  assert.match(html, /Crew/);                 // title
  assert.match(html, /Atlas/);                // row label
  assert.match(html, /CFO/);                  // sublabel
  assert.match(html, /bg-success/);           // working → success tone dot
  assert.match(html, /bg-warning/);           // connecting → warning tone dot
  assert.match(html, /bg-offline/);           // offline tone dot
  assert.match(html, /bg-muted-foreground\/50/); // bare row → neutral dot
});

test('renderer: card.summary renders key-value fields (the converged ```card)', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: statusSummaryDoc }));
  assert.match(html, /Invoice #4021/);        // title
  assert.match(html, /Amount/);               // field label
  assert.match(html, /\$12,400\.00/);         // field value
  assert.match(html, /Method/);
});

test('renderer: an inline-html embed renders a NEUTRAL tile in the engine — never frames untrusted markup', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: htmlEmbedDoc }));
  // the engine refuses to frame agent-authored html — no iframe, no srcdoc, no raw markup leak
  assert.doesNotMatch(html, /<iframe/);
  assert.doesNotMatch(html, /srcDoc|srcdoc/);
  assert.doesNotMatch(html, /<canvas/);      // the agent's markup is NOT injected into the app DOM
  assert.match(html, /widget-embed/);          // the neutral tile is shown
  assert.match(html, /Burn-down canvas/);      // …with the title label
});

test('renderer: an injected embed view receives the html field (the seam carries the canvas)', () => {
  const html = renderToString(
    createElement(BlockKitRenderer, {
      doc: htmlEmbedDoc,
      blockViews: {
        embed: ({ block }) =>
          createElement('iframe', { className: 'rich-canvas', srcDoc: block.html, sandbox: 'allow-scripts' }),
      },
    }),
  );
  assert.match(html, /rich-canvas/);
  assert.match(html, /<iframe/);
  // the host view owns the sealed sandbox — allow-scripts WITHOUT allow-same-origin
  assert.match(html, /sandbox="allow-scripts"/);
  assert.doesNotMatch(html, /allow-same-origin/);
});

test('renderer: an injected embed view overrides the built-in link card (the seam)', () => {
  const html = renderToString(
    createElement(BlockKitRenderer, {
      doc: embedDoc,
      blockViews: {
        embed: ({ block }) => createElement('iframe', { className: 'rich-embed', src: block.url, title: block.title }),
      },
    }),
  );
  // the injected sandboxed-iframe view wins…
  assert.match(html, /rich-embed/);
  assert.match(html, /<iframe/);
  // …and the engine's plain link-card fallback is NOT used for embed
  assert.doesNotMatch(html, /widget-embed/);
});

test('schema: noticeReceiptDoc parses (card.notice + card.receipt)', () => {
  const r = BlockKitDocSchema.safeParse(noticeReceiptDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('renderer: card.notice renders a toned status banner with reused action buttons', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: noticeReceiptDoc }));
  assert.match(html, /widget-card-notice/);
  assert.match(html, /role="status"/);  // a11y: a notice is a status region
  assert.match(html, /Spend paused at the daily cap/);
  assert.match(html, /Resume/);          // action button (via reused ButtonBlockView)
  assert.match(html, /\+\$10/);          // the second action
});

test('renderer: card.receipt renders a display-only receipt (status glyph + fields, no buttons)', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: noticeReceiptDoc }));
  assert.match(html, /widget-card-receipt/);
  assert.match(html, /Refund issued/);
  assert.match(html, /\$42\.00/);        // a field value
  assert.match(html, /AR Collections/);  // actor
  assert.match(html, /2m ago/);          // time
});

test('schema: graphDoc parses (nodes + edges + direction)', () => {
  const r = BlockKitDocSchema.safeParse(graphDoc);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
});

test('renderer: graph falls back to an accessible edge list; orphan nodes still render', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: graphDoc }));
  assert.match(html, /widget-graph/);
  // edges render by node LABEL (not id), with the optional edge label
  assert.match(html, /Intake/);
  assert.match(html, /Triage/);
  assert.match(html, /Resolve/);
  assert.match(html, /auto/);          // the edge label
  // the orphan node (in no edge) is still listed — fallback drops nothing
  assert.match(html, /Archive/);
  // no <svg>/xyflow canvas in the pure fallback
  assert.doesNotMatch(html, /<svg/);
});

test('renderer: an injected graph view overrides the built-in edge list (the seam)', () => {
  const html = renderToString(
    createElement(BlockKitRenderer, {
      doc: graphDoc,
      blockViews: {
        graph: ({ block }) => createElement('div', { className: 'rich-graph' }, `nodes:${block.nodes.length}`),
      },
    }),
  );
  assert.match(html, /rich-graph/);
  assert.match(html, /nodes:4/);
  assert.doesNotMatch(html, /widget-graph/);
});

test('renderer: an injected blockView overrides the built-in for its type (the seam)', () => {
  const html = renderToString(
    createElement(BlockKitRenderer, {
      doc: richContentDoc,
      blockViews: {
        markdown: ({ block }) => createElement('div', { className: 'rich-md' }, `RICH:${block.markdown}`),
      },
    }),
  );
  // the injected markdown view wins…
  assert.match(html, /rich-md/);
  assert.match(html, /RICH:/);
  // …and the engine's plain-text fallback is NOT used for markdown
  assert.doesNotMatch(html, /widget-markdown/);
  // …while unregistered types still use the built-in (file is untouched)
  assert.match(html, /widget-file/);
});

test('renderer: malformed doc shows the error fallback panel (permissive mode default)', () => {
  // Intentionally pass a malformed doc through `as BlockKitDoc` — the
  // permissive renderer path is the contract under test.
  const html = renderToString(createElement(BlockKitRenderer, { doc: malformedDoc as BlockKitDoc }));
  assert.match(html, /widget-error/);
  assert.match(html, /Malformed widget/);
});

test('renderer: malformed doc with permissive=false throws', () => {
  assert.throws(() => {
    renderToString(
      createElement(BlockKitRenderer, {
        doc: malformedDoc as BlockKitDoc,
        permissive: false,
      }),
    );
  }, /invalid document/);
});

test('renderer: empty blocks array still renders the root + source attribute', () => {
  const empty: BlockKitDoc = {
    schema: WIDGET_SCHEMA,
    source: { connector: 'test' },
    blocks: [],
  };
  const html = renderToString(createElement(BlockKitRenderer, { doc: empty }));
  assert.match(html, /widget-root/);
  assert.match(html, /data-widget-source="test"/);
});

// ── Snapshot-style invariants (no full snapshot to keep diff-stability) ───

test('renderer: anthropicCostCard renders both metric blocks', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: anthropicCostCard }));
  // Both metrics must appear with their formatted values.
  assert.match(html, /\$12\.40/);
  assert.match(html, /4,127,000/);
  // Trend glyphs are unicode triangles — assert presence (▲ = up).
  assert.match(html, /▲/);
});

test('renderer: stripeRefundConfirm shows input + confirm action (no dialog before click)', () => {
  const html = renderToString(createElement(BlockKitRenderer, { doc: stripeRefundConfirm }));
  assert.match(html, /widget-input/);
  assert.match(html, /widget-confirm-action/);
  assert.match(html, /Refund \$42\.00/);
  // Dialog is mounted on click — should NOT be in initial server-rendered HTML.
  assert.doesNotMatch(html, /role="dialog"/);
});

// ── Cross-spec contract: connect card → connector OAuth-start route ───────

test('contract: card.connect cta.mode=oauth implies the host POSTs to /oauth/start', () => {
  // The renderer doesn't fetch on its own. This test asserts the documented
  // routing convention by inspecting the fixture's `actions` map, which the
  // host app reads to construct the right URL.
  const card = connectAnthropicCard;
  const startConnect = card.actions?.start_connect;
  if (!startConnect) {
    throw new Error('start_connect must be declared in actions map');
  }
  assert.equal(startConnect.method, 'POST');
  // For api_key mode, the convention is to open a paste modal — for oauth
  // mode, the convention is /v1/connectors/:kind/oauth/start. We don't enforce
  // a specific path here; we assert that the path is workspaces-api-shaped.
  assert.match(startConnect.path, /\/v1\/connectors\/[a-z_]+/);
});

// ── Stored-XSS guard: href scheme allowlist (SOTA-GAP-AUDIT T0-1) ─────────

test('safeHref: allows http(s)/mailto/tel/relative/anchor, rejects javascript:/data:/vbscript:', async () => {
  const { safeHref, isSafeHref, zSafeHref } = await import('../src/safeHref');
  for (const ok of ['https://x.io', 'http://x.io', 'mailto:a@b.co', 'tel:+15551234', '/records/1', '#top', '  https://x.io  ']) {
    assert.equal(isSafeHref(ok), true, ok);
    assert.equal(safeHref(ok), ok);
  }
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:msgbox', 'acme.com', '']) {
    assert.equal(isSafeHref(bad), false, bad);
    assert.equal(safeHref(bad), undefined, bad); // → <a href={undefined}> is inert
  }
  // zod refinement rejects the dangerous scheme that z.string().url() otherwise accepts.
  assert.equal(zSafeHref.safeParse('javascript:alert(1)').success, false);
  assert.equal(zSafeHref.safeParse('https://x.io').success, true);
});

// ── Tests done ────────────────────────────────────────────────────────────

// node:test auto-summarizes. Exit code reflects pass/fail.
