// WS-CONNECTORS-MARKETPLACE — canonical widget fixtures.
//
// Used by the renderer-test (snapshot + invariants) and exported as a public
// subpath so per-connector tests can assert that their action handlers produce
// docs matching these shapes. New connectors should add fixtures here, not
// inline in their test files, so the cross-spec contract stays in one place.

import type { BlockKitDoc } from './types';
import { WIDGET_SCHEMA } from './types';

// ── card.connect (the load-bearing one) ────────────────────────────────────

export const connectAnthropicCard: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { connector: 'anthropic', ref: 'oauth-suggest' },
  blocks: [
    {
      type: 'card.connect',
      connector: 'anthropic',
      displayName: 'Anthropic Claude',
      reason: 'Your fleet needs an LLM provider to take actions. Connect Anthropic to bring agents online.',
      cta: { action_id: 'start_connect', label: 'Connect Anthropic', mode: 'api_key' },
      alt_cta: { action_id: 'dismiss', label: 'Not now' },
    },
  ],
  actions: {
    start_connect: { method: 'POST', path: '/v1/connectors/anthropic/oauth/start' },
    dismiss: { method: 'POST', path: '/v1/internal/widget-dismiss' },
  },
};

// ── A rich GitHub PR card (validates card.summary + section + button accessory) ──

export const githubPRCard: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { connector: 'github', ref: 'pr#1234' },
  blocks: [
    { type: 'header', text: 'PR #1234 — Refactor connector module' },
    {
      type: 'section',
      text: 'Opens 12 files in services/workspaces-api/src/modules/connectors. Status: ready for review.',
      accessory: {
        type: 'button',
        action_id: 'open_in_browser',
        label: 'Open',
        variant: 'default',
      },
    },
    { type: 'divider' },
    {
      type: 'context',
      elements: [
        { kind: 'text', text: 'devin · 2m ago' },
        { kind: 'text', text: '+412 / −89' },
        { kind: 'text', text: '3 checks passing' },
      ],
    },
    {
      type: 'button_group',
      buttons: [
        { action_id: 'approve', label: 'Approve', variant: 'primary' },
        { action_id: 'request_changes', label: 'Request changes', variant: 'default' },
        {
          action_id: 'close',
          label: 'Close',
          variant: 'destructive',
          confirm: {
            title: 'Close PR #1234?',
            message: 'This will close the PR without merging. You can reopen later.',
            confirmLabel: 'Close PR',
          },
        },
      ],
    },
  ],
};

// ── An Anthropic cost card (validates card.metric + context) ──────────────

export const anthropicCostCard: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { connector: 'anthropic', ref: 'cost_24h' },
  blocks: [
    { type: 'header', text: 'Anthropic — last 24h' },
    {
      type: 'card.metric',
      label: 'Spend',
      value: '$12.40',
      trend: 'up',
      delta: '+$2.10',
    },
    {
      type: 'card.metric',
      label: 'Tokens',
      value: '4,127,000',
      trend: 'up',
      delta: '+700K',
    },
    {
      type: 'context',
      elements: [
        { kind: 'text', text: 'Effective rate with 90% cache hit: ~$0.30/MTok' },
      ],
    },
  ],
};

// ── A malformed document (for the permissive-fallback test) ───────────────

export const malformedDoc: unknown = {
  schema: 'nomik.widget.v1',
  source: { connector: 'broken' },
  blocks: [{ type: 'header' /* missing required `text` */ }],
};

// ── An input + confirm_action composition (validates the form path) ───────

export const stripeRefundConfirm: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { connector: 'stripe', ref: 'charge_abc123' },
  blocks: [
    { type: 'header', text: 'Refund charge $42.00' },
    {
      type: 'section',
      text: 'This will refund the full amount to the customer. The charge cannot be re-captured after refund.',
    },
    {
      type: 'input',
      action_id: 'reason',
      label: 'Reason (optional)',
      placeholder: 'Customer requested refund',
      multiline: true,
    },
    {
      type: 'confirm_action',
      action_id: 'submit_refund',
      label: 'Refund $42.00',
      message: 'Refund this charge in full? This cannot be undone.',
      variant: 'destructive',
    },
  ],
};

// ── A table block (validates the rich tabular content view) ───────────────

export const costByAgentTable: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'cost', ref: 'last-24h' },
  blocks: [
    { type: 'header', text: 'Spend by agent — last 24h' },
    {
      type: 'table',
      caption: 'Top agents by spend',
      columns: ['Agent', 'Turns', 'Spend'],
      align: ['left', 'right', 'right'],
      rows: [
        ['Oracle', '142', '$3.18'],
        ['AR Collections', '38', '$0.91'],
        ['Frontend Eng', '12', '$0.27'],
      ],
    },
  ],
};

// ── Rich content: markdown (engine plain-text fallback) + file link ───────

export const richContentDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'rich-1' },
  blocks: [
    { type: 'markdown', markdown: '# Q3 report\n\n- revenue up\n- churn down' },
    { type: 'file', name: 'q3-summary.pdf', href: 'https://example.com/q3-summary.pdf', mime: 'application/pdf', size: 248000 },
  ],
};

// ── A dashboard: chart (engine data-table fallback) + diagram (code fallback) ─

export const dashboardDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'cost', ref: 'dash-1' },
  blocks: [
    {
      type: 'chart',
      chartType: 'bar',
      caption: 'Spend by day',
      unit: '$',
      categories: ['Mon', 'Tue', 'Wed'],
      series: [
        { label: 'Oracle', values: [1.2, 0.8, 1.5] },
        { label: 'Support', values: [0.3, 0.5, 0.2] },
      ],
    },
    { type: 'diagram', format: 'mermaid', source: 'graph TD; A-->B; B-->C;', caption: 'Flow' },
  ],
};

// ── A graph: engine renders a node + directed-edge list; app upgrades via @xyflow ─

export const graphDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'graph-1' },
  blocks: [
    {
      type: 'graph',
      direction: 'LR',
      caption: 'Support flow',
      nodes: [
        { id: 'intake', label: 'Intake' },
        { id: 'triage', label: 'Triage' },
        { id: 'resolve', label: 'Resolve' },
        { id: 'archive', label: 'Archive' }, // orphan — no edge; must still render
      ],
      edges: [
        { from: 'intake', to: 'triage' },
        { from: 'triage', to: 'resolve', label: 'auto' },
      ],
    },
  ],
};

// ── An embed: the engine renders a SAFE link card (never an iframe). The host ──
// app upgrades it to a sandboxed iframe via `blockViews.embed`.

export const embedDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'embed-1' },
  blocks: [
    { type: 'embed', url: 'https://www.figma.com/board/abc123/Q3-plan', title: 'Q3 plan board', provider: 'figma', aspectRatio: 16 / 9 },
    // No title/provider → the link card falls back to the URL host + a 'link' badge.
    { type: 'embed', url: 'https://grafana.example.com/d/xyz/latency' },
  ],
};

// ── card.status (agent roster / health list) + card.summary with key-value fields. These are the ──
// widget-native form of the converged chat ```status / ```card fences (D-WGT-6).
export const statusSummaryDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'ss-1' },
  blocks: [
    {
      type: 'card.status',
      title: 'Crew',
      rows: [
        { label: 'Atlas', sublabel: 'CFO', state: 'working', tone: 'success' },
        { label: 'Dana', sublabel: 'Eng', state: 'connecting', tone: 'warning' },
        { label: 'Rey', sublabel: 'Ops', state: 'offline', tone: 'offline' },
        { label: 'Sol' }, // bare row → neutral dot, no sublabel/state
      ],
    },
    {
      type: 'card.summary',
      title: 'Invoice #4021',
      body: 'Paid in full',
      fields: [
        { label: 'Amount', value: '$12,400.00' },
        { label: 'Method', value: 'ACH' },
      ],
    },
  ],
};

// ── An INLINE agent-authored canvas (the fully-flexible escape hatch). The host ──
// frames `html` via srcdoc in an opaque-origin sandbox (allow-scripts only); the
// ENGINE fallback shows a neutral tile and NEVER frames untrusted markup.
export const htmlEmbedDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'canvas-1' },
  blocks: [
    {
      type: 'embed',
      html: '<style>body{font:13px system-ui;margin:0;padding:8px}</style><h3>Live burn-down</h3><canvas id="c" width="320" height="120"></canvas><script>const x=document.getElementById("c").getContext("2d");x.fillStyle="#3b82f6";x.fillRect(8,8,120,80);</script>',
      title: 'Burn-down canvas',
      provider: 'custom',
      aspectRatio: 16 / 9,
    },
  ],
};

// ── Conv-2 content cards: an interactive notice (with actions) + a receipt ────

export const noticeReceiptDoc: BlockKitDoc = {
  schema: WIDGET_SCHEMA,
  source: { app: 'agent', ref: 'nr-1' },
  blocks: [
    {
      type: 'card.notice',
      tone: 'warning',
      title: 'Spend paused at the daily cap',
      body: 'Agents stopped at $120. Resume to keep going.',
      actions: [
        { action_id: 'resume', label: 'Resume', variant: 'primary' },
        { action_id: 'bump10', label: '+$10' },
      ],
    },
    {
      type: 'card.receipt',
      action: 'Refund issued',
      status: 'ok',
      actor: 'AR Collections',
      time: '2m ago',
      fields: [
        { label: 'Amount', value: '$42.00' },
        { label: 'To', value: 'ending 4242' },
      ],
    },
  ],
};
