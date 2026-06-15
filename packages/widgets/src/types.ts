// WS-CONNECTORS-MARKETPLACE — Block Kit widget dialect (v1).
//
// One TS surface for every widget producer + consumer in the platform:
//   - Connectors emit `BlockKitDoc` from action handlers + trigger results
//   - Oracle's `oracle.suggest_connector` MCP tool emits `card.connect` widgets
//   - Chat surfaces (workspace-web, console-web) render via <BlockKitRenderer />
//   - Action clicks POST to /v1/connections/:id/actions/:actionId
//
// The dialect is a deliberately small fixed component library — no arbitrary
// JS, no React-per-connector, no XSS surface. Mirrors Slack/Discord/Teams's
// proven decade-old shape. The escape hatch (sandboxed iframe via `widget_url`)
// is intentionally NOT in v1; it lands when a real use case demands it.

import { z } from 'zod';
import { zSafeHref, zSafeUrl } from './safeHref';

// ── Document envelope ───────────────────────────────────────────────────────

/** Schema version pinned for forward-compat. Bump only on breaking shape changes. */
export const WIDGET_SCHEMA = 'nomik.widget.v1' as const;

/** Where a widget mounts (WIDGET-SURFACES §6.2): `inline` in the message row,
 *  `panel` in the docked WidgetPane, or `full` screen. Resolved by
 *  `resolveWidgetSurface` (catalog.ts). */
export type WidgetSurface = 'inline' | 'panel' | 'full';

export interface BlockKitDoc {
  schema: typeof WIDGET_SCHEMA;
  /** Provenance — names the originator of the document. Connector emitters
   *  set `connector` (the kind); workflow emitters set `workflow` (id) and
   *  optionally `run` / `version`. Exactly one of `connector` / `workflow`
   *  identifies the producer; `ref` is a stable handle for follow-up. The
   *  chat surface uses this for the "Sent by …" subtitle and to route action
   *  clicks back to the right backend record. */
  source: WidgetSource;
  blocks: ReadonlyArray<Block>;
  /** Map of `action_id` → server route metadata. The renderer calls
   *  `onAction(actionId, context)`; the chat surface composes the request
   *  body from block-level context (e.g. card.workflow_diff exposes
   *  `workflow_id` directly on the block). */
  actions?: Record<string, ActionTarget>;
  // ── next-UX W-1 — addressability + render target (WIDGET-SURFACES §6.1) ─────
  /** Stable id — makes the widget addressable (`?widget=<id>`), threadable, and
   *  the live-update target. Additive; the wire envelope is `.passthrough()`. */
  id?: string;
  /** Where the client mounts it: `inline` (default, in the message row), `panel`
   *  (compact reference in the row → opens full-size in the WidgetPane), or
   *  `full`. `display:undefined` is byte-identical to today. */
  display?: WidgetSurface;
  /** Model binding for live re-projection (e.g. `{kind:'goal', id}`). */
  bind?: { kind: string; id: string };
  /** Hint that this widget receives `widget.updated` overlays. */
  live?: boolean;
}

export interface WidgetSource {
  /** Connector kind for connector-emitted widgets (`card.connect`, action
   *  results, trigger fan-outs). */
  connector?: string;
  /** Workflow id for WS-WORKFLOWS Phase 3 widgets (`card.workflow_diff`,
   *  `card.workflow_run`). */
  workflow?: string;
  /** Workflow run id — set on `card.workflow_run` so the chat surface can
   *  route status updates without re-parsing the block. */
  run?: string;
  /** Workflow spec version — set on `card.workflow_diff` so a proposal
   *  re-renders deterministically against the same version row. */
  version?: number;
  /** Stable widget reference — connector-supplied id for dedup / threading. */
  ref?: string;
  /** App/system-emitted widgets that are neither a connector nor a workflow
   *  (e.g. the `serve` tool's `card.preview`). */
  app?: string;
}

export interface ActionTarget {
  method: 'POST';
  path: string;
}

// ── Block union ─────────────────────────────────────────────────────────────

export type Block =
  // Layout
  | HeaderBlock
  | SectionBlock
  | DividerBlock
  | ContextBlock
  // Content
  | TextBlock
  | CodeBlock
  | ImageBlock
  | ProgressBlock
  | TableBlock
  | MarkdownBlock
  | FileBlock
  | ChartBlock
  | DiagramBlock
  | EmbedBlock
  | GraphBlock
  // Interactive
  | ButtonBlock
  | ButtonGroupBlock
  | SelectBlock
  | InputBlock
  | ConfirmActionBlock
  // Cards
  | CardSummaryBlock
  | CardStatusBlock
  | CardListBlock
  | CardMetricBlock
  | CardDiffBlock
  | CardNoticeBlock
  | CardReceiptBlock
  | CardConnectBlock
  | CardApprovalBlock
  | CardPreviewBlock
  | CardProfileBlock
  | CardElicitBlock
  // WS-WORKFLOWS Phase 3 — workflow primitive widgets
  | CardWorkflowDiffBlock
  | CardWorkflowRunBlock
  | CardWorkflowTemplateInstallBlock
  | WorkflowStepRowBlock;

// ── Layout blocks ───────────────────────────────────────────────────────────

export interface HeaderBlock {
  type: 'header';
  text: string;
}

export interface SectionBlock {
  type: 'section';
  text: string;
  /** Right-aligned accessory (single button, single image, etc). v1 supports
   *  button + image only — the broader accessory shape is a v2 expansion. */
  accessory?: ButtonBlock | ImageBlock;
}

export interface DividerBlock {
  type: 'divider';
}

export interface ContextBlock {
  type: 'context';
  /** Small grey-text elements rendered inline (e.g., "Updated 2m ago • by Devin"). */
  elements: ReadonlyArray<{ kind: 'text'; text: string } | { kind: 'image'; src: string; alt: string }>;
}

// ── Content blocks ──────────────────────────────────────────────────────────

export interface TextBlock {
  type: 'text';
  text: string;
  /** v1 ships plain text; markdown rendering deferred to v2 (would require
   *  react-markdown + a strict allowlist + sanitization audit). Reader should
   *  treat all `text` fields as plain strings for v1. */
  markdown?: false;
}

export interface CodeBlock {
  type: 'code_block';
  language?: string;
  code: string;
}

export interface ImageBlock {
  type: 'image';
  src: string;
  alt: string;
  /** Renderer enforces `loading="lazy"` + sandboxed origin checks. */
}

export interface ProgressBlock {
  type: 'progress';
  /** 0–1 inclusive. Out-of-range values clamp; NaN renders an indeterminate bar. */
  value: number;
  label?: string;
}

/** Tabular data — the rich content view for list/metric tool output, cost
 *  breakdowns, etc. Cells are plain strings (v1, the same no-markdown XSS
 *  posture as TextBlock); the renderer emits a semantic `<table>` with column
 *  scope, an optional caption, and per-column alignment. */
export interface TableBlock {
  type: 'table';
  columns: ReadonlyArray<string>;
  /** Rows of cell values; each row aligns to `columns` by index. */
  rows: ReadonlyArray<ReadonlyArray<string>>;
  caption?: string;
  /** Per-column alignment by index (default 'left'; use 'right' for numerics). */
  align?: ReadonlyArray<'left' | 'right' | 'center'>;
}

/** Markdown content. The ENGINE fallback renders it as PLAIN text (no parsing →
 *  no XSS surface); the host app registers a rich renderer via
 *  `blockViews.markdown` (its audited ChatMarkdown) to upgrade in place. */
export interface MarkdownBlock {
  type: 'markdown';
  markdown: string;
}

/** A file reference — name + optional download/preview href + metadata.
 *  Renders as a compact link card. */
export interface FileBlock {
  type: 'file';
  name: string;
  href?: string;
  /** MIME type — icon hint + a11y. */
  mime?: string;
  /** Size in bytes. */
  size?: number;
}

/** A chart — a lib-agnostic categories × named-series model. The ENGINE fallback
 *  renders the data as an accessible table (the data-table a chart should always
 *  carry); the host app registers a rich renderer (recharts) via
 *  `blockViews.chart`. */
export interface ChartBlock {
  type: 'chart';
  chartType: 'line' | 'bar' | 'area';
  /** Ordered x-axis category labels (e.g. dates). */
  categories: ReadonlyArray<string>;
  /** Named series; each `values` array aligns to `categories` by index. */
  series: ReadonlyArray<{ label: string; values: ReadonlyArray<number> }>;
  caption?: string;
  /** y-axis unit hint for AT + the fallback table (e.g. '$', '%'). */
  unit?: string;
}

/** A diagram from text source. The ENGINE fallback shows the source as code; the
 *  host app registers a rich renderer (MermaidDiagram) via `blockViews.diagram`. */
export interface DiagramBlock {
  type: 'diagram';
  format: 'mermaid';
  source: string;
  caption?: string;
}

/** An embedded surface — the widget escape hatch (WIDGET-SURFACES §6.9 E). Two
 *  mutually-exclusive modes, both rendered by the host app's `blockViews.embed`;
 *  the ENGINE fallback NEVER frames either (it carries zero framing/CSP surface,
 *  so it stays safe in tests, SSR, and audit logs):
 *
 *   - `url` — an EXTERNAL resource by reference (a Figma board, a dashboard, a
 *     video). The host frames an ALLOW-LISTED https provider with
 *     `allow-same-origin` (the third party runs on its OWN origin); a
 *     non-allow-listed url degrades to a safe link card.
 *   - `html` — an AGENT-AUTHORED inline document (the "fully flexible" canvas: a
 *     bespoke chart, a custom layout, an interactive viz the fixed block library
 *     can't express). The host frames it via `srcdoc` in a STRICT OPAQUE-ORIGIN
 *     sandbox (`sandbox="allow-scripts"` only — NO `allow-same-origin`), so the
 *     markup runs sealed: it cannot read the parent DOM, the app's
 *     cookies/storage/session, navigate the top frame, or submit forms. This is
 *     the OWASP/MDN-documented safe way to run untrusted HTML+JS — it preserves
 *     the dialect's "no XSS surface in the app origin" intent while lifting the
 *     fixed-component-library ceiling. The engine fallback shows a neutral tile.
 *
 *  Exactly one of `url` / `html` is set; if both are present `html` wins (the
 *  renderer guards at render time, the codebase's mandatory posture for
 *  agent-authored values — see safeHref.ts). */
export interface EmbedBlock {
  type: 'embed';
  /** EXTERNAL mode — the resource URL. Schema-validated as a safe https URL, so
   *  the fallback link is safe. Mutually exclusive with `html`. */
  url?: string;
  /** INLINE mode — agent-authored HTML (may include `<script>`/`<style>`). Framed
   *  via `srcdoc` in an opaque-origin sandbox (no app access). Mutually exclusive
   *  with `url`. */
  html?: string;
  /** Human label for the link card + the host iframe's title (a11y). */
  title?: string;
  /** Provider hint (e.g. 'figma', 'youtube', 'looker') — a badge + analytics tag.
   *  For `html` mode, defaults to 'custom'. */
  provider?: string;
  /** Preferred aspect ratio (width / height, e.g. 16/9) for the host iframe; the fallback
   *  link card ignores it. For `html` mode it means "give me a FIXED box of this ratio";
   *  OMIT it to let the canvas size to its own content (the default). */
  aspectRatio?: number;
}

/** A node/edge GRAPH — a dependency DAG, an org chart, a workflow topology
 *  (WIDGET-SURFACES §6.9 D). The ENGINE fallback renders an accessible node +
 *  directed-edge list (the structure a graph should always carry in text); the
 *  host app registers a rich renderer (`@xyflow/react` + dagre layout, reusing
 *  RunDagView) via `blockViews.graph`. */
export interface GraphBlock {
  type: 'graph';
  /** Nodes — a stable `id` + a display `label`. */
  nodes: ReadonlyArray<{ id: string; label: string }>;
  /** Directed edges between node ids, with an optional edge label. */
  edges: ReadonlyArray<{ from: string; to: string; label?: string }>;
  /** Layout direction hint for the host renderer — 'TB' top→bottom (default) or 'LR' left→right. */
  direction?: 'TB' | 'LR';
  caption?: string;
}

// ── Interactive blocks ──────────────────────────────────────────────────────

export type ButtonVariant = 'default' | 'primary' | 'destructive' | 'ghost';

export interface ButtonBlock {
  type: 'button';
  action_id: string;
  label: string;
  variant?: ButtonVariant;
  /** Optional confirmation dialog before firing the action. */
  confirm?: { title: string; message: string; confirmLabel: string };
  disabled?: boolean;
}

export interface ButtonGroupBlock {
  type: 'button_group';
  buttons: ReadonlyArray<Omit<ButtonBlock, 'type'>>;
}

export interface SelectBlock {
  type: 'select';
  action_id: string;
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  default?: string;
}

export interface InputBlock {
  type: 'input';
  action_id: string;
  label: string;
  placeholder?: string;
  /** Pre-filled initial value — lets an agent hand the operator a draft to edit. */
  default?: string;
  /** Validation hint; the connector is the source of truth — renderer just
   *  surfaces the hint and submits the raw value. */
  pattern?: string;
  required?: boolean;
  multiline?: boolean;
}

export interface ConfirmActionBlock {
  type: 'confirm_action';
  action_id: string;
  label: string;
  /** The confirmation copy — distinct from `ButtonBlock.confirm` because this
   *  block has no body of its own, so the message IS the block. */
  message: string;
  variant?: 'default' | 'destructive';
}

// ── Card blocks (specialized layouts; sugar over section + content) ─────────

export interface CardSummaryBlock {
  type: 'card.summary';
  title: string;
  body: string;
  /** Optional key/value rows rendered as a definition list below the body — the
   *  widget-native form of the chat ```card fence's `fields`. */
  fields?: ReadonlyArray<{ label: string; value: string }>;
  footer?: string;
  href?: string;
  thumbnail?: ImageBlock;
}

/** A compact status roster — a title + rows, each a labelled entity with a leading
 *  semantic status dot (e.g. an agent roster, a service health list, a checklist).
 *  The widget-native form of the chat ```status fence; `tone` carries the dot color
 *  semantically so the engine stays free of any app status vocabulary. */
export interface CardStatusRow {
  /** Primary label (e.g. an agent name). */
  label: string;
  /** Secondary label, shown muted (e.g. a role). */
  sublabel?: string;
  /** Free-text state shown at the end of the row (e.g. 'working'). */
  state?: string;
  /** Semantic tone for the leading dot. Defaults to 'neutral'. */
  tone?: 'success' | 'warning' | 'danger' | 'offline' | 'neutral';
}
export interface CardStatusBlock {
  type: 'card.status';
  title?: string;
  rows: ReadonlyArray<CardStatusRow>;
}

export interface CardListBlock {
  type: 'card.list';
  title?: string;
  items: ReadonlyArray<{
    title: string;
    subtitle?: string;
    rightText?: string;
    href?: string;
  }>;
}

export interface CardMetricBlock {
  type: 'card.metric';
  label: string;
  value: string;
  trend?: 'up' | 'down' | 'flat';
  delta?: string;
}

export interface CardDiffBlock {
  type: 'card.diff';
  title: string;
  /** Unified diff hunk strings. Renderer applies syntax highlighting. */
  hunks: ReadonlyArray<string>;
}

/** WIDGET-SURFACES §6.9 Conv-2 — an interactive, model-bound NOTICE: a toned
 *  banner with a title, optional body, and optional inline actions. The
 *  convergence target for `BudgetPausedRow` (rate-limit + Resume/+10) and the
 *  `ActionControlCard` pattern. Actions reuse the button spec and route through
 *  the renderer's `onAction`, so a notice can carry "Resume" / "+10" / "Review"
 *  without a separate button_group. */
export interface CardNoticeBlock {
  type: 'card.notice';
  /** Banner tone — info (neutral) · warning (soft) · critical (destructive) · success. */
  tone: 'info' | 'warning' | 'critical' | 'success';
  title: string;
  body?: string;
  /** Inline action buttons (e.g. Resume · +10), each routed through onAction. */
  actions?: ReadonlyArray<Omit<ButtonBlock, 'type'>>;
}

/** WIDGET-SURFACES §6.9 Conv-2 — a display-only RECEIPT for a completed action
 *  ("Refund issued ✓", "Deploy started"). The convergence target for the
 *  `ActionReceiptCard` pattern. No actions — a receipt records what happened; a
 *  follow-up decision is its own notice/approval. */
export interface CardReceiptBlock {
  type: 'card.receipt';
  /** The receipt headline — what happened, e.g. "Refund issued". */
  action: string;
  /** Outcome — drives the status glyph + tone (default 'ok'). */
  status?: 'ok' | 'pending' | 'failed';
  /** Who performed it (display label) — e.g. "Nomik" / "AR Collections". */
  actor?: string;
  /** ISO timestamp or a human time string. */
  time?: string;
  /** Key/value detail rows — e.g. Amount: $42.00 · To: card ••4242. */
  fields?: ReadonlyArray<{ label: string; value: string }>;
}

/** WS-CONNECTORS-MARKETPLACE §4 — specialized for the chat-driven connect flow.
 *  Emitted by `oracle.suggest_connector` and by 412 fleet-dormant responses. */
export interface CardConnectBlock {
  type: 'card.connect';
  connector: string;
  displayName: string;
  /** Why this connector — user-visible, written by Nomik or the gate response. */
  reason: string;
  cta: {
    action_id: string;
    label: string;
    /** When the click should kick off OAuth, the renderer routes to
     *  POST /v1/connectors/:kind/oauth/start; for api-key paths, it opens
     *  the paste modal in the host app. The host decides via `mode`. */
    mode: 'oauth' | 'api_key' | 'wif';
  };
  alt_cta?: {
    action_id: string;
    label: string;
  };
  /** Phase 7 (Connector Plane, 2026-05-31) — lifecycle state. Defaults to 'idle' (CTA enabled,
   *  fresh suggestion). The chat surface flips this client-side on click ('connecting') and the
   *  workspace's NATS subscriber flips it to 'connected' on connector.activated or 'failed' on
   *  connector.broken. Each state shows a different visual + disables/enables the CTA. */
  state?: 'idle' | 'connecting' | 'connected' | 'failed';
  /** Phase 7 — populated when state==='failed' so the operator sees WHY (revoked, scope refused,
   *  provider error). Renderer shows it in red below the title; absent when state ≠ 'failed'. */
  failureReason?: string;
}

/** AGENT-PREVIEW-AND-SERVICE-EXPOSURE — emitted by the `serve` tool when an agent exposes a running
 *  web server. Renders an "Open preview" link that opens the app in a new tab. D-PREVIEW-9: the open
 *  is a client-side navigation (a plain anchor), NOT a backend action — so there's no entry in
 *  BlockKitDoc.actions and the chat surface never routes it through routeWidgetAction. */
export interface CardPreviewBlock {
  type: 'card.preview';
  /** The reachable preview URL (dev `*.localhost:8088`, prod `preview-<port>-<agentId>.nomik.ai`). */
  url: string;
  /** The container port the server listens on (shown as context). */
  port: number;
  /** Optional human label ("Storefront", "API docs"). */
  name?: string;
  status: 'ready' | 'closed';
}

/** AGENT-TOOL-PLANE.md §12 Phase 14a — agent-profile card. Default render for
 *  `agent_describe`'s structuredContent when the agent's send_message attaches
 *  `widgetHint: {kind: 'auto'}`. Compact "who is this agent" panel with avatar,
 *  role, persona summary, and tier badge (oracle/fleet/oracle). Click-through
 *  (when `href` is present) opens the agent's profile in workspace-web. */
export interface CardProfileBlock {
  type: 'card.profile';
  /** Agent id — used as the data attribute for correlation with WS events. */
  id: string;
  /** Display name (e.g. "Nomik", "billing-specialist"). */
  name: string;
  /** Role/title shown under the name. */
  role?: string;
  /** Display alias (an `@-name` distinct from `name`). */
  alias?: string;
  /** Kind chip — drives badge color. `oracle` = Oracle persona; `specialist` = domain agent. */
  kind?: 'oracle' | 'specialist';
  /** Two-to-three-line persona summary the operator reads to know what this
   *  agent does. Plain text; renderer applies line-clamp. */
  persona_summary?: string;
  /** Optional avatar URL (https). Renderer falls back to a generated initials
   *  glyph when absent. */
  avatar_url?: string;
  /** Status line — e.g. "active · 3 tasks claimed" or "standby". */
  tagline?: string;
  /** Optional deep-link to the agent's profile page in workspace-web. */
  href?: string;
}

/** AGENT-TOOL-PLANE.md §13 Phase 15 — adaptive elicitation card emitted by `ask_user`.
 *  Renders a question + an input control matched to `input_type`. The renderer composes
 *  primitives from interactive.tsx (InputBlockView / SelectBlockView / ButtonGroupBlockView)
 *  rather than introducing new low-level inputs. Click handlers POST through the standard
 *  widgetActionRouter to runtime-api's `/v1/asks/:askId/answer` endpoint — first-click-wins
 *  per D-ASK-3 (the KV revision check at the server enforces). Per D64 the agent never sees
 *  the click; the answer arrives as a `user_answer` inbox envelope. */
export interface CardElicitBlock {
  type: 'card.elicit';
  /** UUIDv7 — correlates the widget with the AGENT_ASKS KV record + the agent's pending
   *  `[needs_user_input askId=...]` state. */
  ask_id: string;
  /** The question rendered above the input control. Plain text; one or two lines max. */
  question: string;
  /** Which input control to render. `composite` walks `schema.properties` and emits one
   *  Input/Select per property (vertical stack per D-ASK-2). `wizard` (D-ASK-10) renders a
   *  numbered tab strip + step-at-a-time form using `steps[]` below. */
  input_type: 'text' | 'select' | 'multiselect' | 'checkbox' | 'exclusive' | 'composite' | 'wizard';
  /** Choice catalog for select/multiselect/checkbox/exclusive variants. Omit for text/composite. */
  options?: ReadonlyArray<{ value: string; label: string; description?: string }>;
  /** Pre-filled answer the operator can confirm with one click — agent's best guess. */
  default_value?: string | ReadonlyArray<string>;
  /** Per D-ASK-1 — JSON Schema describing the form for `input_type:'composite'`. The
   *  renderer walks `properties` to emit one input row per field. The server validates
   *  the submitted answer against the same schema. Per-field cap 8 enforced server-side. */
  schema?: Record<string, unknown>;
  /** D-ASK-10 — step definitions for `input_type:'wizard'`. Each step is its own
   *  sub-question with its own input control. The wizard submits a single payload
   *  `value: Record<step.id, stepAnswer>` once the user reaches the final step. */
  steps?: ReadonlyArray<{
    id: string;
    title: string;
    question?: string;
    input_type: 'text' | 'select' | 'multiselect' | 'checkbox' | 'exclusive';
    options?: ReadonlyArray<{ value: string; label: string; description?: string }>;
    default_value?: string | ReadonlyArray<string>;
    placeholder?: string;
  }>;
  /** Action id the chat surface POSTs back on Submit. */
  submit_action_id: string;
  /** Optional "Skip" action id — when present, the renderer shows a Skip button that
   *  posts `{declined: true}`; absent = no Skip control. */
  skip_action_id?: string;
  // ── ASK-STATEFUL (2026-06-14) — durable answered state. The elicit card is a LIVING widget
  // (doc-level `id`+`live`): on `/asks/:id/answer`, runtime-api writes a v2 AGENT_WIDGETS doc with
  // the answered status + value set here, and the FE's useChannelWidgetLiveness overlay/hydrate
  // restores it across channel switches + reloads. Without this the card holds its "submitted"
  // state only in local React state, so a remount re-prompts ("Awaiting your input"). Mirrors how
  // card.approval threads ApprovalLiveState. Absent ⇒ pending (legacy / not-yet-answered). */
  answered_status?: 'answered' | 'declined';
  /** The submitted answer, echoed back so a remounted/reloaded card shows what was chosen, not the
   *  default. Shape mirrors the submit payload: string (text/select/exclusive), string[]
   *  (multiselect/checkbox), object (composite), or Record<step.id, answer> (wizard). null when
   *  skipped. */
  answer_value?: unknown;
}

// ── WS-WORKFLOWS Phase 3 — workflow widgets ─────────────────────────────────
//
// Three new card types + one atom row for the workflow primitive. Emitted by:
//   - `workflow_propose` MCP tool → card.workflow_diff (Approve/Reject)
//   - `workflow_run` MCP tool / run dispatch → card.workflow_run (live status)
//   - block.workflow_step rows compose into both cards above
//   - card.workflow_template_install is a v2 marketplace stub — declared so
//     the slot exists; the renderer ships a "coming soon" placeholder.

export interface WorkflowStepRow {
  step_id: string;
  kind: string;                                              // one of the 10 step kinds (string for forward-compat)
  name?: string;
  /** Server-truth state from workflow_step_run when in 'run' card context;
   *  ignored in the 'diff' card (proposals haven't run yet). */
  status?: 'running' | 'success' | 'failed' | 'skipped' | 'gated' | 'pending';
  /** Human-readable 1-line summary (e.g. "slack · post_message"). */
  summary?: string;
  duration_ms?: number;
  cost_usd_cents?: number;
}

export interface WorkflowStepRowBlock {
  type: 'block.workflow_step';
  step: WorkflowStepRow;
}

/** D-APPROVAL-INLINE — inline approval card for `request_approval` (Bug C fix).
 *  Mirrors card.workflow_diff: the chat surface renders Approve/Deny buttons that
 *  POST directly to the runtime-api approvals endpoint via the BlockKitDoc.actions
 *  map. Per the D64 boundary, the connector (workspaces-api) handles the click —
 *  the agent never observes it. The agent's text reply still appears below as
 *  context; the widget IS the call-to-action. */
export interface CardApprovalBlock {
  type: 'card.approval';
  /** Approval id (board KV row id) — the action handler resolves THIS id. */
  approval_id: string;
  /** Plain-language summary of what's being approved. From the agent's
   *  `request_approval(action, …)` argument. */
  action: string;
  /** Optional context the agent passed via `request_approval(reason, …)`. */
  details?: string;
  /** Display label of the requester (alias / display name). The renderer
   *  resolves the actual id from BlockKitDoc.source if needed. */
  requester_label?: string;
  /** Action ids the chat surface POSTs back to. Both map into BlockKitDoc.actions:
   *  `{method:'POST', path:'/api/sandbox/approvals/<approval_id>/resolve'}` with
   *  body `{decision:'approve'|'deny'}` selected by which button fired. */
  approve_action_id: string;
  deny_action_id: string;
  // ── ACTION-APPROVAL-GATE.md P3 — structured-gate fields (all optional, so
  // legacy free-text request_approval cards render unchanged) ────────────────
  /** Risk category of the held action (money/outbound/destructive/…). Renders a
   *  coloured badge so the operator decides on the consequence, not just text. */
  risk_category?: 'money' | 'outbound' | 'destructive' | 'access' | 'org' | 'release' | 'data';
  /** Gate level that produced this card (review | approval | human-only). */
  gate_level?: 'review' | 'approval' | 'human-only';
  /** One-line, credential-safe evidence ("To: x · Subject: y", "$40k to ACME"). */
  evidence_summary?: string;
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — WHOSE account a held connector
   *  action touches, so the operator sees it before deciding. 'personal' ⇒ a member's own binding
   *  (acting_account_email = the provider account, e.g. alice@firm.fr); 'workspace' ⇒ shared. */
  acting_scope?: 'personal' | 'workspace';
  acting_account_email?: string;
  /** ISO-8601 expiry — a pending approval expires (no infinite waiting). */
  expires_at?: string;
}

// PR2 — live state the renderer threads into CardApprovalView so the widget
// reflects the current truth (pending → resolved → executed → hire lifecycle)
// instead of "Approve/Deny buttons forever". The chat surface looks up the
// state per approval_id (e.g., via apps/workspace-web's useApprovalState hook)
// and passes it down to BlockKitRenderer.
export type HireWidgetState =
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'DENIED'
  | 'PROVISIONING'
  | 'BLOCKED_FLEET_DORMANT'
  | 'ACTIVE'
  | 'FAILED';

/** APPROVAL-FLOW-REDESIGN v0.3.0 — full canonical 8-state lifecycle
 *  (D-AP-7). The widget renders a distinct affordance per state so the
 *  operator sees the truth — pending Approve/Deny buttons; the
 *  carrying-out spinner; the executed receipt; the failed error tile with
 *  the failure detail; the cancelled/expired terminal with a re-request
 *  affordance. Collapsing to 3 states would lose the carrying-out → executed
 *  transition that D-AG-5 / D-AP-1 makes server-side. */
export type ApprovalLiveStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'carrying-out'
  | 'executed'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface ApprovalLiveState {
  status: ApprovalLiveStatus;
  /** Free-text rationale — set by the operator on deny, or by the system on
   *  expired / cancelled / failed when a description is available. */
  reason?: string;
  /** ISO-8601 timestamp the approval reached its current state. The widget
   *  uses this to render "Resolved 2m ago" or "Failed at 14:03 UTC". */
  resolvedAt?: string;
  /** Resolved display label for the approver (when known). */
  approverLabel?: string;
  /** Server-execute result for `executed` (D-AG-5 / D-AP-1) — the platform
   *  ran the typed action; this is the receipt body the agent + operator
   *  see ("messageId: gh-7", "delivered to 3 recipients", etc.). Type is
   *  open because each connector defines its own shape. */
  result?: unknown;
  /** Server-execute error detail for `failed`. The renderer surfaces this
   *  in a muted red panel under the failed badge so the operator can decide
   *  retry vs escalate. */
  failureDetail?: string;
  /** Joined HireRequest state when the approval is hire-flagged. Lets the
   *  widget render the full provisioning → active | blocked lifecycle. */
  hire?: {
    state: HireWidgetState;
    role: string;
    agentId?: string;
    runtimeSessionId?: string;
    errorMessage?: string;
  };
}

export interface CardWorkflowDiffBlock {
  type: 'card.workflow_diff';
  /** Workflow id this proposal addresses. UPDATE proposals re-target an
   *  existing id; CREATE proposals provide a new id the server will accept. */
  workflow_id: string;
  workflow_name: string;
  description?: string;
  /** 'create' → no current_steps; 'update' → both arrays populated so the
   *  renderer can show side-by-side. */
  change: 'create' | 'update';
  proposed_steps: ReadonlyArray<WorkflowStepRow>;
  current_steps?: ReadonlyArray<WorkflowStepRow>;
  /** Approval gate ids the chat surface POSTs back to via resolve_approval. */
  approve_action_id: string;
  reject_action_id: string;
  /** Trigger descriptor so the card isn't trigger-blind — a human approving a
   *  `* * * * *` cron should SEE it's a schedule (and how often) before clicking,
   *  not just an unlabeled Approve. Optional for back-compat with older producers. */
  trigger?: {
    kind: string;
    cron?: string;
    timezone?: string;
    source?: string;
  };
}

export type RunStatusLite =
  | 'pending' | 'running' | 'success' | 'failed'
  | 'gated' | 'timed_out' | 'budget_exceeded' | 'cancelled';

export interface CardWorkflowRunBlock {
  type: 'card.workflow_run';
  workflow_id: string;
  workflow_name: string;
  run_id: string;
  status: RunStatusLite;
  started_at: string;
  /** Current in-flight step id; absent when the run hasn't started or is terminal. */
  current_step_id?: string;
  steps_total?: number;
  steps_completed?: number;
  cost_usd_cents?: number;
  /** Cancel button action id (chat surface POSTs to
   *  /v1/workspaces/:ws/workflow-runs/:runId/cancel). Absent when the run
   *  is already terminal so the renderer hides the button. */
  cancel_action_id?: string;
  /** Deep-link path that opens the run-detail page in workspace-web. The
   *  chat surface wraps it for routing as it sees fit. */
  detail_href?: string;
}

export interface CardWorkflowTemplateInstallBlock {
  type: 'card.workflow_template_install';
  template_id: string;
  template_name: string;
  description?: string;
  install_action_id: string;
}

// ── Zod schemas (runtime validation at the API + chat boundary) ─────────────
//
// The TS types above are the source of truth; the zod schemas below mirror
// them so producers (action handlers, MCP tools) can validate before emission
// and consumers (the renderer's hostile-input path) can reject malformed
// documents instead of crashing the chat surface.
//
// Kept intentionally simple — z.discriminatedUnion on `type` for blocks; one
// schema per block type so error messages name the failing block clearly.

const ButtonVariantSchema = z.enum(['default', 'primary', 'destructive', 'ghost']);

const ConfirmSchema = z.object({
  title: z.string(),
  message: z.string(),
  confirmLabel: z.string(),
});

const ButtonSchema = z.object({
  type: z.literal('button'),
  action_id: z.string(),
  label: z.string(),
  variant: ButtonVariantSchema.optional(),
  confirm: ConfirmSchema.optional(),
  disabled: z.boolean().optional(),
});

const ImageSchema = z.object({
  type: z.literal('image'),
  src: z.string().url(),
  alt: z.string(),
});

const WorkflowStepRowSchema = z.object({
  step_id: z.string(),
  kind: z.string(),
  name: z.string().optional(),
  status: z.enum(['running', 'success', 'failed', 'skipped', 'gated', 'pending']).optional(),
  summary: z.string().optional(),
  duration_ms: z.number().optional(),
  cost_usd_cents: z.number().optional(),
});

export const BlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('header'), text: z.string() }),
  z.object({
    type: z.literal('section'),
    text: z.string(),
    accessory: z.union([ButtonSchema, ImageSchema]).optional(),
  }),
  z.object({ type: z.literal('divider') }),
  z.object({
    type: z.literal('context'),
    elements: z.array(z.union([
      z.object({ kind: z.literal('text'), text: z.string() }),
      z.object({ kind: z.literal('image'), src: z.string().url(), alt: z.string() }),
    ])),
  }),
  z.object({ type: z.literal('text'), text: z.string(), markdown: z.literal(false).optional() }),
  z.object({ type: z.literal('code_block'), language: z.string().optional(), code: z.string() }),
  ImageSchema,
  z.object({ type: z.literal('progress'), value: z.number(), label: z.string().optional() }),
  z.object({
    type: z.literal('table'),
    columns: z.array(z.string()),
    rows: z.array(z.array(z.string())),
    caption: z.string().optional(),
    align: z.array(z.enum(['left', 'right', 'center'])).optional(),
  }),
  z.object({ type: z.literal('markdown'), markdown: z.string() }),
  z.object({
    type: z.literal('file'),
    name: z.string(),
    href: zSafeHref.optional(),
    mime: z.string().optional(),
    size: z.number().optional(),
  }),
  z.object({
    type: z.literal('chart'),
    chartType: z.enum(['line', 'bar', 'area']),
    categories: z.array(z.string()),
    series: z.array(z.object({ label: z.string(), values: z.array(z.number()) })),
    caption: z.string().optional(),
    unit: z.string().optional(),
  }),
  z.object({
    type: z.literal('diagram'),
    format: z.literal('mermaid'),
    source: z.string(),
    caption: z.string().optional(),
  }),
  z.object({
    // Two mutually-exclusive modes — `url` (allow-listed external, framed) XOR
    // `html` (agent-authored, opaque-origin sandbox). Both optional at the schema
    // level (discriminatedUnion members can't carry a cross-field .refine); the
    // renderer enforces precedence + safety at render time. A doc with neither
    // renders the engine's neutral fallback tile, never a frame.
    type: z.literal('embed'),
    url: zSafeUrl.optional(),
    html: z.string().optional(),
    title: z.string().optional(),
    provider: z.string().optional(),
    aspectRatio: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal('graph'),
    nodes: z.array(z.object({ id: z.string(), label: z.string() })),
    edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().optional() })),
    direction: z.enum(['TB', 'LR']).optional(),
    caption: z.string().optional(),
  }),
  ButtonSchema,
  z.object({
    type: z.literal('button_group'),
    buttons: z.array(ButtonSchema.omit({ type: true })),
  }),
  z.object({
    type: z.literal('select'),
    action_id: z.string(),
    label: z.string(),
    options: z.array(z.object({ value: z.string(), label: z.string() })),
    default: z.string().optional(),
  }),
  z.object({
    type: z.literal('input'),
    action_id: z.string(),
    label: z.string(),
    placeholder: z.string().optional(),
    default: z.string().optional(),
    pattern: z.string().optional(),
    required: z.boolean().optional(),
    multiline: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('confirm_action'),
    action_id: z.string(),
    label: z.string(),
    message: z.string(),
    variant: z.enum(['default', 'destructive']).optional(),
  }),
  z.object({
    type: z.literal('card.summary'),
    title: z.string(),
    body: z.string(),
    fields: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
    footer: z.string().optional(),
    href: zSafeHref.optional(),
    thumbnail: ImageSchema.optional(),
  }),
  z.object({
    type: z.literal('card.status'),
    title: z.string().optional(),
    rows: z.array(z.object({
      label: z.string(),
      sublabel: z.string().optional(),
      state: z.string().optional(),
      tone: z.enum(['success', 'warning', 'danger', 'offline', 'neutral']).optional(),
    })),
  }),
  z.object({
    type: z.literal('card.list'),
    title: z.string().optional(),
    items: z.array(z.object({
      title: z.string(),
      subtitle: z.string().optional(),
      rightText: z.string().optional(),
      href: zSafeHref.optional(),
    })),
  }),
  z.object({
    type: z.literal('card.metric'),
    label: z.string(),
    value: z.string(),
    trend: z.enum(['up', 'down', 'flat']).optional(),
    delta: z.string().optional(),
  }),
  z.object({
    type: z.literal('card.diff'),
    title: z.string(),
    hunks: z.array(z.string()),
  }),
  z.object({
    type: z.literal('card.notice'),
    tone: z.enum(['info', 'warning', 'critical', 'success']),
    title: z.string(),
    body: z.string().optional(),
    actions: z.array(ButtonSchema.omit({ type: true })).optional(),
  }),
  z.object({
    type: z.literal('card.receipt'),
    action: z.string(),
    status: z.enum(['ok', 'pending', 'failed']).optional(),
    actor: z.string().optional(),
    time: z.string().optional(),
    fields: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  }),
  z.object({
    type: z.literal('card.connect'),
    connector: z.string(),
    displayName: z.string(),
    reason: z.string(),
    cta: z.object({
      action_id: z.string(),
      label: z.string(),
      mode: z.enum(['oauth', 'api_key', 'wif']),
    }),
    alt_cta: z.object({
      action_id: z.string(),
      label: z.string(),
    }).optional(),
    // Phase 7 (Connector Plane, 2026-05-31) — lifecycle state machine on the connect card.
    // idle → connecting (click) → connected (activated) or failed (broken/revoked).
    state: z.enum(['idle', 'connecting', 'connected', 'failed']).optional(),
    failureReason: z.string().optional(),
  }),
  // AGENT-PREVIEW-AND-SERVICE-EXPOSURE — preview card (open-in-new-tab link).
  z.object({
    type: z.literal('card.preview'),
    url: zSafeUrl,
    port: z.number().int(),
    name: z.string().optional(),
    status: z.enum(['ready', 'closed']),
  }),
  // AGENT-TOOL-PLANE.md §12 Phase 14a — agent profile card.
  z.object({
    type: z.literal('card.profile'),
    id: z.string(),
    name: z.string(),
    role: z.string().optional(),
    alias: z.string().optional(),
    kind: z.enum(['oracle', 'specialist']).optional(),
    persona_summary: z.string().optional(),
    avatar_url: z.string().url().optional(),
    tagline: z.string().optional(),
    href: zSafeHref.optional(),
  }),
  // AGENT-TOOL-PLANE.md §13 Phase 15 — adaptive elicitation card (ask_user).
  // `input_type: 'wizard'` (D-ASK-10, 2026-05-31) renders a multi-step form: numbered tab strip
  // at the top, one sub-question per step, Previous/Next/Submit at the bottom. Each step
  // declares its own input_type so the wizard reuses the existing per-input controls. The final
  // posted value is a `Record<step.id, stepAnswer>`.
  z.object({
    type: z.literal('card.elicit'),
    ask_id: z.string(),
    question: z.string(),
    input_type: z.enum(['text', 'select', 'multiselect', 'checkbox', 'exclusive', 'composite', 'wizard']),
    options: z.array(z.object({
      value: z.string(),
      label: z.string(),
      description: z.string().optional(),
    })).optional(),
    default_value: z.union([z.string(), z.array(z.string())]).optional(),
    schema: z.record(z.unknown()).optional(),
    steps: z.array(z.object({
      id: z.string(),
      title: z.string(),
      question: z.string().optional(),
      input_type: z.enum(['text', 'select', 'multiselect', 'checkbox', 'exclusive']),
      options: z.array(z.object({
        value: z.string(),
        label: z.string(),
        description: z.string().optional(),
      })).optional(),
      default_value: z.union([z.string(), z.array(z.string())]).optional(),
      placeholder: z.string().optional(),
    })).optional(),
    submit_action_id: z.string(),
    skip_action_id: z.string().optional(),
    // ASK-STATEFUL — durable answered state written by runtime-api into the living-widget v2 doc.
    // Declared so the default-strip parse keeps them (the views derive their terminal phase + the
    // displayed answer from these instead of local-only React state).
    answered_status: z.enum(['answered', 'declined']).optional(),
    answer_value: z.unknown().optional(),
  }),
  // D-APPROVAL-INLINE — inline approval card.
  z.object({
    type: z.literal('card.approval'),
    approval_id: z.string(),
    action: z.string(),
    details: z.string().optional(),
    requester_label: z.string().optional(),
    approve_action_id: z.string(),
    deny_action_id: z.string(),
    // ACTION-APPROVAL-GATE.md P3 — structured-gate fields (optional; legacy cards unaffected).
    risk_category: z.enum(['money', 'outbound', 'destructive', 'access', 'org', 'release', 'data']).optional(),
    gate_level: z.enum(['review', 'approval', 'human-only']).optional(),
    evidence_summary: z.string().optional(),
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — whose account the held action
    // touches (declared so the .strict() parse keeps them instead of stripping).
    acting_scope: z.enum(['personal', 'workspace']).optional(),
    acting_account_email: z.string().optional(),
    expires_at: z.string().optional(),
  }),
  // ── WS-WORKFLOWS Phase 3 ───────────────────────────────────────────────
  z.object({
    type: z.literal('block.workflow_step'),
    step: WorkflowStepRowSchema,
  }),
  z.object({
    type: z.literal('card.workflow_diff'),
    workflow_id: z.string(),
    workflow_name: z.string(),
    description: z.string().optional(),
    change: z.enum(['create', 'update']),
    proposed_steps: z.array(WorkflowStepRowSchema),
    current_steps: z.array(WorkflowStepRowSchema).optional(),
    approve_action_id: z.string(),
    reject_action_id: z.string(),
    trigger: z.object({
      kind: z.string(),
      cron: z.string().optional(),
      timezone: z.string().optional(),
      source: z.string().optional(),
    }).optional(),
  }),
  z.object({
    type: z.literal('card.workflow_run'),
    workflow_id: z.string(),
    workflow_name: z.string(),
    run_id: z.string(),
    status: z.enum(['pending', 'running', 'success', 'failed', 'gated', 'timed_out', 'budget_exceeded', 'cancelled']),
    started_at: z.string(),
    current_step_id: z.string().optional(),
    steps_total: z.number().int().optional(),
    steps_completed: z.number().int().optional(),
    cost_usd_cents: z.number().int().optional(),
    cancel_action_id: z.string().optional(),
    detail_href: zSafeHref.optional(),
  }),
  z.object({
    type: z.literal('card.workflow_template_install'),
    template_id: z.string(),
    template_name: z.string(),
    description: z.string().optional(),
    install_action_id: z.string(),
  }),
]);

export const WidgetSourceSchema = z
  .object({
    connector: z.string().optional(),
    workflow: z.string().optional(),
    run: z.string().optional(),
    version: z.number().optional(),
    ref: z.string().optional(),
    app: z.string().optional(),
  })
  .refine((s) => Boolean(s.connector || s.workflow || s.app), {
    message: 'source must identify a connector, workflow, or app',
  });

export const BlockKitDocSchema = z.object({
  schema: z.literal(WIDGET_SCHEMA),
  source: WidgetSourceSchema,
  blocks: z.array(BlockSchema),
  actions: z.record(z.string(), z.object({
    method: z.literal('POST'),
    path: z.string(),
  })).optional(),
  // next-UX W-1 — addressability + render target (additive).
  id: z.string().optional(),
  display: z.enum(['inline', 'panel', 'full']).optional(),
  bind: z.object({ kind: z.string(), id: z.string() }).optional(),
  live: z.boolean().optional(),
}) satisfies z.ZodType<BlockKitDoc>;

// ── Action callback contract ────────────────────────────────────────────────

export interface ActionContext {
  /** The block-level action_id (matches one entry in `BlockKitDoc.actions`
   *  when present). The connector uses this to pick the right handler. */
  actionId: string;
  /** When the action fires from an input/select/elicit, the current field value.
   *  Phase 15 (AGENT-TOOL-PLANE.md §13) widened from `string | number` to `unknown`
   *  so card.elicit can ride composite (object) and multiselect (string[]) values
   *  through the same channel. Routers narrow per block type. */
  value?: unknown;
  /** The widget's source — connector + ref — so the action handler can find
   *  the originating record. */
  source: BlockKitDoc['source'];
}

/** What a host's action handler may report back so a card can settle its own UI
 *  (in-flight → done/error) instead of staying stuck on "…ing". Optional: a host
 *  that returns void/Promise<void> still works — cards treat that as fire-and-forget. */
export interface ActionOutcome {
  ok: boolean;
  status?: number;
  /** Human-readable failure detail (the host already surfaces it; cards may inline it). */
  message?: string;
}

export type ActionHandler = (context: ActionContext) => void | Promise<void | ActionOutcome>;
