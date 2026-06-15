// AGENT-TOOL-PLANE.md §12 Phase 14a — widget renderer catalog.
//
// One entry per (widgetHint.kind → BlockKitDoc) translation. Tool authors who
// want a typed panel rendered for their tool's structuredContent declare a
// `widgetHint.kind = '<CardKind>'` in their MCP handler's response, and add the
// matching renderer here. The worker's `send_message` handler (Phase 14c)
// reads the most recent tool_result.structuredContent.widgetHint.kind and
// invokes the renderer to wrap the payload into a BlockKitDoc, which then
// flows through the same inbox-envelope `widget` path that mode-2 widgets use
// (proven by request_approval / workflow_propose / etc).
//
// D-WIDG-1 contract: this catalog supports MODE-1 (agent-mediated). Mode-2
// (server-side direct emit from MCP handlers) is independent and stays in
// `agent-runtime/mcp-agent-server/widgets.js` for now — the refactor that
// would route mode-2 through this catalog is tracked as a §12 follow-up.
//
// Adding a new renderer (the recipe):
//   1. Ensure your tool's structuredContent includes `widgetHint: {kind, ref?}`.
//   2. Add the matching entry below — the function takes the FULL
//      structuredContent payload and returns a complete BlockKitDoc.
//   3. The CI gate `test:widget-catalog-completeness` enforces that every
//      `card.*` kind in `BlockSchema` either lives in this catalog OR is
//      explicitly listed in MODE_2_ONLY (side-effect cards like card.approval
//      that are never derived from tool structuredContent).

import type {
  BlockKitDoc,
  WidgetSurface,
  CardProfileBlock,
  CardSummaryBlock,
  CardListBlock,
  CardMetricBlock,
  CardDiffBlock,
} from './types';
import { WIDGET_SCHEMA, BlockKitDocSchema } from './types';

/** Card kinds that ONLY ship via mode-2 (server-side direct emit from MCP
 *  handlers). These are not derived from tool structuredContent and therefore
 *  do not need a catalog entry. The completeness gate skips them. */
export const MODE_2_ONLY: ReadonlySet<string> = new Set([
  'card.approval',                    // request_approval → emitApprovalWidget
  'card.connect',                     // connector_suggest → buildSuggestConnectorWidget
  'card.preview',                     // serve/app_serve → publishPreviewCard
  'card.workflow_diff',               // workflow_propose → buildWorkflowDiffWidget
  'card.workflow_run',                // workflow_run → buildWorkflowRunWidget
  'card.workflow_template_install',   // (v2 marketplace stub)
  'card.elicit',                      // ask_user (Phase 15) → AGENT_ASKS KV + side-effect publish
]);

/** A renderer takes a tool's structuredContent payload and returns a complete
 *  BlockKitDoc ready to ride on a deliverToInbox `widget` field. Payload typing
 *  is `unknown` because each tool ships its own shape — the renderer is
 *  responsible for narrowing + validating. Throw on malformed input; the
 *  worker's mode-1 wrapper catches + falls through to text rendering. */
export type WidgetRenderer = (payload: unknown) => BlockKitDoc;

// ── card.profile renderer (default for agent_describe) ──────────────────────
//
// Source shape mirrors `projectAgentDescription` in
// `agent-runtime/mcp-agent-server/oracle-tools.js`:
//   { id, alias, kind, status, persona, eagerTools, deferredTools }
//
// Maps onto CardProfileBlock with `alias` as the display name (the Oracle's alias IS "Nomik";
// specialist agents' aliases are their working names). `persona` → `persona_summary`, `status` →
// `tagline`. ORACLE-UNIFICATION P4: payload reads `kind` canonically.

interface AgentDescribePayload {
  id: string;
  alias?: string;
  name?: string;                                   // optional override; falls back to alias/id
  role?: string;
  kind?: 'oracle' | 'specialist';
  persona?: string;
  persona_summary?: string;                         // alternative slot for renderers building the payload directly
  status?: string;
  tagline?: string;
  avatar_url?: string;
  href?: string;
}

function isAgentDescribePayload(v: unknown): v is AgentDescribePayload {
  if (!v || typeof v !== 'object') return false;
  return typeof (v as { id?: unknown }).id === 'string';
}

function renderCardProfile(payload: unknown): BlockKitDoc {
  if (!isAgentDescribePayload(payload)) {
    throw new Error('card.profile: payload must include a string `id` field');
  }
  const name = payload.name || payload.alias || payload.id;
  const summary = payload.persona_summary || payload.persona;
  const tagline = payload.tagline || payload.status;
  const block: CardProfileBlock = {
    type: 'card.profile',
    id: payload.id,
    name,
    ...(payload.role ? { role: payload.role } : {}),
    ...(payload.alias && payload.alias !== name ? { alias: payload.alias } : {}),
    ...(payload.kind ? { kind: payload.kind } : {}),
    ...(summary ? { persona_summary: summary } : {}),
    ...(payload.avatar_url ? { avatar_url: payload.avatar_url } : {}),
    ...(tagline ? { tagline } : {}),
    ...(payload.href ? { href: payload.href } : {}),
  };
  return {
    schema: WIDGET_SCHEMA,
    source: { app: 'agent-describe', ref: payload.id },
    blocks: [block],
  };
}

// ── Generic card renderers ──────────────────────────────────────────────────
//
// `card.summary` / `card.list` / `card.metric` / `card.diff` are generic
// shapes; a tool whose structuredContent matches the card shape directly can
// declare `widgetHint.kind = 'card.list'` (etc.) and these renderers pass the
// payload straight through into a BlockKitDoc. Tools whose shape DOESN'T match
// directly should ship their own dedicated kind (e.g. `card.profile`).
//
// The pass-through trusts the SCHEMA, not the input: the renderer constructs a
// candidate block from the payload, then runs the whole BlockKitDoc through
// BlockKitDocSchema.safeParse — on failure, throws with the validator's error
// message. This gives tool authors a single feedback loop ("does my
// structuredContent match the card shape?") instead of two parallel ones.

function genericCardRenderer<K extends string>(kind: K, sourceApp: string): WidgetRenderer {
  return (payload: unknown): BlockKitDoc => {
    if (!payload || typeof payload !== 'object') {
      throw new Error(`${kind}: payload must be an object matching the card shape`);
    }
    const doc: BlockKitDoc = {
      schema: WIDGET_SCHEMA,
      source: { app: sourceApp },
      blocks: [{ type: kind, ...(payload as Record<string, unknown>) } as unknown as BlockKitDoc['blocks'][number]],
    };
    const parsed = BlockKitDocSchema.safeParse(doc);
    if (!parsed.success) {
      throw new Error(`${kind}: payload did not match block schema — ${parsed.error.message}`);
    }
    return parsed.data;
  };
}

// ── The catalog ─────────────────────────────────────────────────────────────

/** Map of widgetHint.kind → renderer. Mode-1 lookup: `WIDGET_RENDERERS[kind]?.(payload)`.
 *  Returns undefined for kinds not yet wired — caller falls through to text. */
export const WIDGET_RENDERERS: Readonly<Record<string, WidgetRenderer>> = Object.freeze({
  'card.profile': renderCardProfile,
  // Generic pass-through renderers — tool authors set widgetHint.kind to one of
  // these when their structuredContent already matches the card shape (Phase 14b
  // wires the first batch: board_task_list → card.list, board_task_get →
  // card.summary, etc.).
  'card.summary': genericCardRenderer<'card.summary'>('card.summary', 'tool-summary'),
  'card.status': genericCardRenderer<'card.status'>('card.status', 'tool-status'),
  'card.list': genericCardRenderer<'card.list'>('card.list', 'tool-list'),
  'card.metric': genericCardRenderer<'card.metric'>('card.metric', 'tool-metric'),
  'card.diff': genericCardRenderer<'card.diff'>('card.diff', 'tool-diff'),
  // WIDGET-SURFACES §6.9 Conv-2 — generic content cards a tool can emit directly.
  'card.notice': genericCardRenderer<'card.notice'>('card.notice', 'tool-notice'),
  'card.receipt': genericCardRenderer<'card.receipt'>('card.receipt', 'tool-receipt'),
});

/** The set of card kinds this catalog claims responsibility for. Used by the
 *  completeness CI gate so a new card kind in BlockSchema can't ship without
 *  either a renderer here or an explicit MODE_2_ONLY exemption. */
export const CATALOG_KINDS: ReadonlySet<string> = new Set(Object.keys(WIDGET_RENDERERS));

// ── Surface routing (WIDGET-SURFACES §6.2) ──────────────────────────────────
//
// A widget can render `inline` (in the message row), `panel` (the docked
// WidgetPane), or `full`. Three things decide where: an explicit per-view user
// override, the doc's own `display` (W-1), and a per-kind default. Data-heavy
// kinds (a chart, a graph, an embedded board, a running workflow) read better
// in the panel than crammed into a chat row, so they default there; everything
// else stays inline. The resolver is PURE — the app's MessageRow inline-vs-
// reference branch + the WidgetPane consume it, but the policy lives here beside
// the catalog so "where does this kind go" has one home.

/** Per-kind default surface. Only NON-inline kinds are listed — every other kind
 *  resolves to 'inline'. Keyed by block/card `type`. */
export const SURFACE_DEFAULTS: Readonly<Record<string, WidgetSurface>> = Object.freeze({
  chart: 'panel',
  graph: 'panel',
  embed: 'panel',
  'card.workflow_run': 'panel',
});

/** Resolve where a widget mounts. Precedence (spec §6.2):
 *  explicit user override > the doc's own `display` > the kind default > 'inline'.
 *  `kind` is the doc's representative block kind (e.g. its first block's type or
 *  the widgetHint.kind) — the caller decides what stands for the doc. */
export function resolveWidgetSurface(
  doc: { display?: WidgetSurface } | null | undefined,
  kind: string | undefined,
  userOverride?: WidgetSurface,
): WidgetSurface {
  return userOverride ?? doc?.display ?? (kind ? SURFACE_DEFAULTS[kind] : undefined) ?? 'inline';
}
