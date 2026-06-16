// Phase 4 — Zod schemas as the single source of truth for every static squad MCP tool.
// AGENT-TOOL-PLANE.md §11 + CONTRIBUTING-A-TOOL.md §6. zod-to-json-schema derives the wire
// JSON Schema for Anthropic's tool input_schema; safeParse validates at the dispatcher boundary
// (mcp-agent-server callTool). Errors get tagged with a stable machine code so the persona's
// VERBATIM ERROR SURFACING discipline can quote them.
//
// All schemas .strict() — extra fields are dropped (Phase 2 contract: the model should not send
// fields the tool doesn't read). The dispatcher's parseOrError helper turns Zod failures into
// the MCP error envelope (`{ content: [{type:'text', text: '[validation_failed] ...'}], isError: true }`).
//
// JSON Schema generation: `zodToJsonSchema(s, { target: 'jsonSchema7', $refStrategy: 'none' })`
// produces an inline-ref-free Draft-07 schema, then we strip the `$schema` field for Anthropic
// compatibility (Anthropic accepts the schema body but flags unknown top-level keys).

import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Phase 8 (AGENT-TOOL-PLANE.md §3.16): every MUTATING tool accepts an optional `idempotencyKey`.
 *  Dispatcher computes (workspaceId, agentId, toolName, key | sha256(args)) and consults the
 *  AGENT_TOOL_DEDUP KV bucket (5-min TTL) before executing. Repeats inside the window return
 *  `[idempotent_duplicate]`. Auto-hash on omit. Read-only tools (search/list/get) don't have it. */
const IdempotencyKey = z.string().min(8).max(128).optional()
  .describe('Caller-supplied stable string to dedupe retries within a 5-min window. Omit → auto-hash of input args.');

/** Strip $schema + $ref-mangled artifacts so the JSON Schema is a clean inline shape. Anthropic's
 *  tool input_schema validator accepts JSON Schema body but flags unknown top-level fields. */
export function toJsonSchema(schema: z.ZodType<any>): Record<string, unknown> {
  // Cast to `unknown` first to dodge zod-to-json-schema's deeply-recursive generic type which TS
  // can't narrow without infinite-instantiation noise. The runtime shape is plain JSON Schema.
  const out = (zodToJsonSchema as unknown as (s: unknown, opts: unknown) => Record<string, unknown>)(
    schema, { target: 'jsonSchema7', $refStrategy: 'none' },
  );
  delete out['$schema'];
  delete out['definitions'];
  return out;
}

// ── COMMS ─────────────────────────────────────────────────────────────────────
// 🧭 AUTO MODEL ROUTING — the routed model + reasoning effort the producing turn ran on. The worker
// (asTools, schema-driven) auto-injects these onto EVERY message-producing tool that merges them, so
// the chat-history model badge shows on every surfaced message — send_message/say replies, ask_user
// elicitations, widget posts — not just the turn_result auto-reply. `.strict()` drops undeclared
// fields, so a message tool MUST merge this to keep them. Display-only — never agent-settable.
const MODEL_BADGE_FIELDS = { model: z.string().optional(), effort: z.string().optional() };

export const SendMessageInput = z.object({
  to: z.string().min(1),
  message: z.string().min(1),
  thread: z.string().optional(),
  broadcast: z.boolean().optional(),
  mentions: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)).max(32).optional()
    .describe('Optional structured mentions — agent ids or reserved tokens (oracle, nomik, all, here, channel, everyone, operator, humans, you). Merges with body-parse; structured wins on conflict.'),
  // Phase 14c (AGENT-TOOL-PLANE.md §12 D-WIDG-4) — agent-mediated mode-1 widget attach.
  widgetHint: z.object({
    kind: z.string().min(1)
      .describe("'auto' = reuse the most recent tool_result.structuredContent.widgetHint.kind. Or a specific 'card.<X>' to override."),
    ref: z.string().optional().describe('stable handle (e.g. an entity id) — overrides the source ref'),
  }).strict().optional()
    .describe("When set, wraps the latest tool_result.structuredContent into a typed widget for the chat surface. Pass `{kind:'auto'}` after a read-heavy tool (board_task_list, agent_describe, connector_list, workflow_list, workflow_run_inspect, knowledge_search, memory_search, board_task_get) to surface a rich panel; pass nothing to send plain text. The agent never sees click events (D64)."),
  // Auto-injected by the agent-worker for every send_message call (asTools.ts RUN_STAMPED_TOOLS).
  // The handler stamps these onto the persisted transcript so message ↔ activity-turn share one id
  // (exact trace binding on reload, no timestamp proximity guessing). Optional because direct
  // callers (tests, manual MCP invocations) may not have a run context.
  runId: z.string().optional(),
  traceId: z.string().optional(),
  // next-UX P2 NDB-2 (goal spine) — auto-injected AND ALWAYS OVERWRITTEN by the worker (asTools
  // goalId branch, same posture as wakerAssertion): a model-supplied value never survives. Rides
  // the outbound envelope as currentGoalId so the recipient's turn inherits the goal (cross-hop,
  // like traceId) and its work attributes to it.
  goalId: z.string().optional(),
  // MESSAGE-CORRECTION-SPEC — id of a prior message of YOURS that this one corrects. Sends a normal
  // message the UI links back to the original (and marks the original "corrected"). It is a
  // clarification, not an undo — it does NOT retract or reverse any action you already took (use the
  // proper compensating action for that). It routes like any message, so it can re-engage a reader.
  // `.strict()` would drop this if undeclared — keep it on the schema.
  correctsId: z.string().optional(),
  // 🧭 AUTO MODEL ROUTING — routed model + effort for the per-message badge (see MODEL_BADGE_FIELDS).
  ...MODEL_BADGE_FIELDS,
}).strict();

// SEQUENTIAL-MESSAGES-SAY-TOOL.md — `say` posts to the CURRENT channel mid-turn (a tool_use keeps
// the turn alive), so an agent can send several sequential messages in one turn. Unlike send_message
// it takes NO destination: `channelId`/`thread` are auto-injected by the worker (asTools) from the
// in-flight turn's scope; the model passes only `message` (+ optional mentions/correctsId). Fleet-wide
// (every agent), bounded by a per-turn cap in the handler.
export const SayInput = z.object({
  message: z.string().min(1),
  // Auto-injected by the worker from the turn's scope — the model does NOT pass these.
  channelId: z.string().optional(),
  thread: z.string().optional(),
  mentions: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)).max(32).optional()
    .describe('Optional structured mentions — same set as send_message (agent ids or reserved tokens).'),
  correctsId: z.string().optional(),
  // Auto-injected (asTools RUN_STAMPED_TOOLS) so the message ↔ activity-turn share one id.
  runId: z.string().optional(),
  traceId: z.string().optional(),
  // NDB-2 — auto-injected + always overwritten by the worker (see SendMessageInput.goalId).
  goalId: z.string().optional(),
  // 🧭 AUTO MODEL ROUTING — routed model + effort for the per-message badge (see MODEL_BADGE_FIELDS).
  ...MODEL_BADGE_FIELDS,
}).strict();

export const ReadChannelInput = z.object({
  channelId: z.string().min(1),
  limit: z.number().int().min(1).max(200).optional().describe('newest N to return (default 30, max 200)'),
  before: z.number().int().optional().describe("a prior result's nextCursor — returns the page of OLDER messages"),
  q: z.string().optional().describe('only messages whose text contains this substring'),
  from: z.string().optional().describe('only messages from this @agent / name / id'),
  format: z.enum(['compact', 'full']).optional().describe('full (default): verbatim content; compact: truncate long bodies for cheap scanning'),
}).strict();

export const ReadThreadInput = z.object({
  channelId: z.string().min(1),
  rootId: z.string().min(1),
  limit: z.number().int().min(1).max(200).optional().describe('newest N replies (default 50, max 200)'),
  before: z.number().int().optional().describe("a prior result's nextCursor — returns OLDER replies"),
  q: z.string().optional().describe('only replies whose text contains this substring'),
  format: z.enum(['compact', 'full']).optional().describe('full (default): verbatim; compact: truncate long bodies for scanning'),
}).strict();

// ── VISIBILITY ────────────────────────────────────────────────────────────────
export const AgentListInput = z.object({}).strict();
export const AgentDescribeInput = z.object({
  agentId: z.string().min(1).describe("The peer's agent UUID. Use agent_list first if you only have an alias."),
}).strict();
export const ChannelListInput = z.object({
  kind: z.enum(['global', 'group', 'dm']).optional().describe('Optional — return only channels of this kind. Omit for all.'),
}).strict();

// ── CONNECTORS ────────────────────────────────────────────────────────────────
// CONNECTOR-PLANE-V2 §3 (2026-05-31) — stratified shape. Bare call returns ACTIVE bindings
// only (cheap default). Pass `scope:'all'` + `cursor` to browse the unbound tail; pass
// `filter` to inspect one kind. Pagination bounds the response regardless of catalog size.
export const ConnectorListInput = z.object({
  filter: z.string().optional().describe('Substring on kind/displayName (case-insensitive). When set, returns full rows for matches; overrides `scope`.'),
  scope: z.enum(['active', 'all']).optional().describe("'active' (default) = bound connectors only; 'all' = bound + unbound (paginated)."),
  limit: z.number().int().min(1).max(25).optional().describe('Max rows per page (default 10, max 25). Bounds the per-call token cost.'),
  cursor: z.string().optional().describe('Opaque next-page handle from a prior call (returned in `cursor` when more rows exist).'),
}).strict();

export const ConnectorBindingListInput = z.object({
  status: z.enum(['pending', 'active', 'revoked', 'broken']).optional().describe('Optional binding-status filter.'),
}).strict();

// GOVERNANCE-APPROVALS-AUTONOMY-MANDATE — `mandate_list` is the agent's read into
// its OWN standing spend authorities (the capped, operator-SIGNED grants that let
// it pay through a connector without a per-payment approval). Read-only, deferred
// (behind tool_search): an agent reaches for it to check spend headroom before
// committing to a money workflow. Self-scoped server-side (the agent's JWT id).
export const MandateListInput = z.object({
  connectorKind: z.string().min(1).max(40).optional().describe('Optional: only mandates for this connector kind (e.g. "qonto", "stripe", "wise").'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 1 (observe posture) — read-only reflexes that let the agent
// SEE the governance state it operates under (previously it was blind to its own autonomy dial /
// kill-switch / spend). No side effects; all three are member-readable server-side. Deferred
// (reached via tool_search) — the fleet pulls them before a consequential action or to answer
// "how much have we spent". Bucket A, read-only — no trust change.
export const AutonomyGetInput = z.object({}).strict();
export const KillswitchGetInput = z.object({}).strict();
export const CostQueryInput = z.object({
  groupBy: z.enum(['agent', 'model', 'day', 'goal']).optional().describe('Roll spend up by this dimension (default: totals only). "goal" attributes spend to the goal the work served.'),
  from: z.string().min(1).optional().describe('ISO timestamp — start of the window (inclusive). Omit for all-time.'),
  to: z.string().min(1).optional().describe('ISO timestamp — end of the window (inclusive). Omit for now.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 2 (connector lifecycle) — request to revoke (disconnect) a
// binding. ACCESS-class write: server-side this holds a connector.revoke approval for a human; the
// executor carries it out on approve. Deferred (tool_search).
export const ConnectorRevokeInput = z.object({
  bindingId: z.string().min(1).describe('The connector binding id to revoke — the `binding.id` of an active row from connector_list.'),
  reason: z.string().max(280).optional().describe('Why you are revoking it — shown on the approval card the human sees.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 3 (records views) — manage SAVED VIEWS (presentation prefs;
// member-gated endpoints, no approval). create | update | delete.
export const RecordViewInput = z.object({
  op: z.enum(['create', 'update', 'delete']).describe('create a saved view, update one, or delete one.'),
  objectType: z.string().min(1).describe('The object type the view belongs to (e.g. "deal", "contact").'),
  viewId: z.string().min(1).optional().describe('Required for update/delete — the id of the saved view.'),
  kind: z.enum(['table', 'kanban', 'calendar', 'form', 'gallery']).optional().describe('View layout (required for create; optional patch for update).'),
  config: z.record(z.string(), z.unknown()).optional().describe('View config — filters / sort / group / columns / groupBy, etc.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 3 (records schema) — request a structural change. RELEASE-class:
// the server holds a record.schema approval for an owner; the executor applies it on approve.
export const RecordSchemaInput = z.object({
  op: z.enum(['define_type', 'rename_field', 'promote_field']).describe('define a new object type, rename a field, or promote a field to a sortable/filterable column.'),
  key: z.string().min(1).optional().describe('define_type: the object type key (snake_case, e.g. "deal").'),
  label: z.string().min(1).optional().describe('define_type: the human label (e.g. "Deals").'),
  fields: z.array(z.record(z.string(), z.unknown())).optional().describe('define_type: field definitions — each {key, type, label?, sortable?, filterable?}.'),
  objectType: z.string().min(1).optional().describe('rename_field / promote_field: the object type key.'),
  from: z.string().min(1).optional().describe('rename_field: current field key.'),
  to: z.string().min(1).optional().describe('rename_field: new field key.'),
  field: z.string().min(1).optional().describe('promote_field: the field key to promote.'),
  pgType: z.enum(['text', 'numeric', 'integer', 'boolean', 'timestamptz', 'date', 'jsonb']).optional().describe('promote_field: the column type to promote to.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 4 (suite modules) — request install/uninstall of a workspace suite
// module. RELEASE-class: the server holds a module.manage approval for an owner; install is also
// entitlement-checked at request time.
export const ModuleManageInput = z.object({
  op: z.enum(['install', 'uninstall']).describe('install or uninstall the module.'),
  moduleId: z.string().min(1).describe('The suite module id from the catalog (e.g. "crm", "finance", "support", "analytics").'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 6 (external/BYO agents) — request register/revoke of an external
// agent (an HTTPS endpoint the platform dispatches to). The server holds an external_agent.manage
// approval for an admin (register → org, revoke → access); the endpoint URL is SSRF-validated.
export const ExternalAgentManageInput = z.object({
  op: z.enum(['register', 'revoke']).describe('register a new external/BYO agent, or revoke one.'),
  label: z.string().min(1).max(255).optional().describe('register: a human label for the agent.'),
  endpointUrl: z.string().min(1).optional().describe('register: the HTTPS endpoint to dispatch to (SSRF-validated — public hosts only).'),
  grantedTools: z.array(z.string()).optional().describe('register: tool names the external agent may use (allow-list).'),
  externalAgentId: z.string().min(1).optional().describe('revoke: the external agent id to revoke.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — PROPOSE an autonomy-dial change; a human commits.
// The agent never sets the dial directly (the propose holds an approval only a human resolves).
const AUTONOMY_LEVEL = z.enum(['suggest', 'one-click', 'auto']);
export const AutonomyProposeInput = z.object({
  posture: z.object({
    money: AUTONOMY_LEVEL,
    releases: AUTONOMY_LEVEL,
    outbound: AUTONOMY_LEVEL,
    code: AUTONOMY_LEVEL,
    data: AUTONOMY_LEVEL,
    routine: AUTONOMY_LEVEL,
  }).describe('The COMPLETE autonomy posture — all six action classes (send every axis, like the dial UI does). Each: suggest | one-click | auto.'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — PROPOSE a membership change-role/remove; an admin
// commits. (Adding/inviting a member is NOT here — its invite logic is reused via the human routes.)
export const MemberManageInput = z.object({
  op: z.enum(['invite', 'change_role', 'remove']).describe('invite a person by email, change a member\'s role, or remove a member.'),
  email: z.string().min(1).optional().describe('invite: the email to invite (added if they have an account, else emailed a token-bearing invite).'),
  principalId: z.string().min(1).optional().describe('change_role / remove: the target member\'s principal id (from the members list).'),
  role: z.enum(['owner', 'admin', 'member']).optional().describe('invite / change_role: the role (default member).'),
}).strict();

// AGENT-CAPABILITY-GAP-AUDIT Phase 9 (bucket B) — PROPOSE a workspace settings change (name/description);
// an admin/owner commits. At least one of name/description is required.
export const WorkspaceUpdateInput = z.object({
  name: z.string().min(1).max(120).optional().describe('New workspace name.'),
  description: z.string().max(2000).optional().describe('New workspace description.'),
}).strict();

// Phase 3 (Connector Plane, 2026-05-31) — `capability_resolve` is the deferred intent-routing
// primitive. The model passes a free-text intent ("email", "send sms", "look up a customer") and
// gets back a ranked set of `{kind, displayName, capabilities, binding}` matches it can use to
// pick the right `<kind>.<action>` (active) or `connector_suggest({kind})` (unbound). Lives
// behind tool_search so it doesn't bloat the eager set — the fleet reaches for it only when
// kind discovery is the actual blocker.
export const CapabilityResolveInput = z.object({
  intent: z.string().min(1).max(200).describe('Free-text user intent to route. Examples: "email", "send sms", "look up a customer", "store a file", "issue tracker for the SRE team". The handler maps to canonical capabilities + matches catalog rows.'),
  limit: z.number().int().min(1).max(20).optional().describe('Max rows to return (default 10).'),
}).strict();

// CONNECTOR-PLANE-V2 §4 (2026-05-31) — discovery primitive paired with the `<kind>_action`
// umbrella. The model calls this to learn the action catalog + per-action input schemas for
// ONE bound kind on demand, instead of paying for every action's schema in tools/list every
// turn. Deferred (behind tool_search) — used at most once per (kind, session).
export const ConnectorActionsInput = z.object({
  kind: z.string().min(1).describe('Canonical connector kind from connector_list (or its alias). Returns the action catalog + JSON-Schema-shaped inputSchema for each action so you can pass the right `params` shape to `<kind>_action({action, params})`.'),
}).strict();

/** connector_suggest's `kind` enum is DYNAMICALLY populated from the live connector catalog at
 *  tools/list time (see handler). We define the schema with a wide string + a runtime check in
 *  the handler that the value is in the current catalog. */
export const ConnectorSuggestInput = z.object({
  // Phase 11 (AGENT-TOOL-PLANE.md §6 P11): kind is OPTIONAL at Zod boundary so the handler can
  // soft-elicit (return catalog inline) when omitted, instead of a generic validation envelope.
  // Real MCP elicitation/create requires engine-side handler — tracked as Phase 6.5 follow-up.
  kind: z.string().min(1).optional(),
  reason: z.string().min(1).describe('One sentence the operator will see, explaining why this integration is being suggested.'),
  // Phase 1 (2026-05-31) — channelId is REQUIRED. The prior default to `channel.global` sent the
  // card.connect widget to #general when the operator was reading in a group/DM channel; the
  // operator never saw the widget and re-asked, the Oracle mis-diagnosed the catalog and the flow
  // collapsed. Now the model must pass the asker's channelId explicitly; Phase 4 (dispatcher
  // auto-inject) will populate it from the active envelope when the model omits it.
  channelId: z.string().min(1).describe('REQUIRED. The channel where the operator is reading — `channel.<id>` or `dm.<a>.<b>` from your situation header (or the inbound envelope when relaying a fleet ask). The widget MUST land here, not at a default.'),
  thread: z.string().optional().describe('Optional thread rootId — keep the suggestion inside an existing thread.'),
}).strict();

export const QueryOracleInput = z.object({
  question: z.string().min(1).describe('The capability question in one or two sentences, in your own words.'),
  topic: z.enum(['capability', 'connector', 'agent', 'workflow']).describe('Hint to help Nomik recognize the question shape.'),
  channelId: z.string().optional().describe('The channel you want Nomik to reply IN — usually your current channel. Defaults to channel.global.'),
}).strict();

// ── BOARD ─────────────────────────────────────────────────────────────────────
export const BoardTaskCreateInput = z.object({
  title: z.string().min(1),
  details: z.string().optional(),
  // Start the task in a non-default state. Without this a new task is `open` (or `claimed` when
  // owned); the natural model of "park this as blocked from the start" or "I'm starting on this
  // now" otherwise eats a wasted board_task_update round-trip. Same enum board_task_update accepts.
  // Pair with `note` to capture WHY (e.g. the blocker). (TL-board_task_create-rejects-state-key-raw-zod)
  state: z.enum(['in_progress', 'in_review', 'done', 'blocked']).optional()
    .describe("start the task in this state instead of open/claimed — e.g. 'blocked' to park it from the start (pair with note to say why)"),
  note: z.string().optional()
    .describe('a first log note recorded on the creation event — e.g. WHY it starts blocked'),
  acceptanceCriteria: z.array(z.string()).optional(),
  channelId: z.string().min(1).describe('the board: "global" (org-wide) or a channel/group id (that squad\'s board)'),
  owners: z.array(z.string()).optional().describe('agents accountable (ids or names); usually one'),
  parentTaskId: z.string().optional().describe('epic this is a sub-task of (same board)'),
  dependsOn: z.array(z.string()).optional().describe('task ids this is blocked by (often another board); cannot be done until they are'),
  priority: z.enum(['low', 'medium', 'high']).optional(),
  // next-UX P2 NDB-1 (goal spine) — CONTEXT-STAMPED, never model-set: the worker (asTools goalId
  // branch) ALWAYS overwrites this with the turn's goal or strips a model-supplied value (same
  // posture as wakerAssertion). The created task carries it into the KV row + the board read-model,
  // so goal rollups (tasks done/total) attribute without the model's involvement (invariant #4).
  goalId: z.string().optional(),
}).strict();

export const BoardTaskUpdateInput = z.object({
  taskId: z.string().min(1),
  state: z.enum(['in_progress', 'in_review', 'done', 'blocked']).optional(),
  note: z.string().optional(),
  artifactPath: z.string().optional(),
  owners: z.array(z.string()).optional().describe('full owner list (ids or names); replaces the current set'),
  reviewers: z.array(z.string()).optional().describe('full reviewer list (ids or names); replaces the current set'),
  dependsOn: z.array(z.string()).optional().describe("cross-board blocker task ids; replaces the set. Can't be done while any is open."),
}).strict();

export const BoardTaskListInput = z.object({
  channelId: z.string().optional(),
  state: z.string().optional(),
  owner: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional().describe('max rows (default 50, max 200)'),
}).strict();

export const BoardTaskGetInput = z.object({
  taskId: z.string().min(1),
}).strict();

export const BoardTaskClaimInput = z.object({
  taskId: z.string().min(1),
}).strict();

export const BoardArtifactShareInput = z.object({
  path: z.string().min(1),
  taskId: z.string().optional(),
}).strict();

// ── APPROVALS + FLOOR ─────────────────────────────────────────────────────────
export const RaiseHandInput = z.object({
  channelId: z.string().min(1),
  intent: z.string().min(1),
}).strict();

// APPROVAL-FLOW-REDESIGN v0.2 Phase β2c + δ + ε — canonical request/resolve shape.
//
// `summary` (was `action: string` in the legacy shape) is the one-line label
// the operator sees on the card. `typedAction` (optional) carries the
// REPLAYABLE action the platform server-executes on approve (D-AP-1 /
// D-AG-5) — when present + kind in {connector.action, agent.hire,
// workflow.activate}, the agent NEVER re-performs; the platform runs it.
// `expiresInHours` (1..168) overrides the 24h default (D-AP-24). `idempotencyKey`
// closes R21 (request_approval retried after network blip won't duplicate).
export const RequestApprovalInput = z.object({
  summary: z.string().min(1).max(500),
  approver: z.string().min(1),
  typedAction: z.object({
    kind: z.enum(['connector.action', 'agent.hire', 'workflow.activate', 'adhoc']),
    connectorKind: z.string().min(1).optional(),
    bindingId: z.string().min(1).optional(),
    actionName: z.string().min(1).optional(),
    input: z.unknown().optional(),
    summary: z.string().optional(),
  }).strict().optional(),
  taskId: z.string().optional(),
  details: z.string().optional(),
  channelId: z.string().optional(),
  threadId: z.string().optional(),
  messageId: z.string().optional(),
  expiresInHours: z.number().int().min(1).max(168).optional(),
  idempotencyKey: z.string().min(1).optional(),
  // NDB-2 — auto-injected + always overwritten by the worker (asTools goalId branch): the raised
  // approval attributes to the turn's goal (action_approval.goal_id → goal approvals rollup).
  goalId: z.string().optional(),
}).strict();

export const ResolveApprovalInput = z.object({
  approvalId: z.string().min(1),
  decision: z.enum(['approve', 'deny']),
  reason: z.string().optional(),
}).strict();

// APPROVAL-FLOW-REDESIGN v0.2 Phase ε — the 3-verb addition (D-AP-11).
// `approval_get` fetches one record. `approval_list` lists the agent's own
// pending/recent approvals (D-AP-25 always self-scoped). `approval_cancel`
// retracts a pending approval the agent owns.
export const ApprovalGetInput = z.object({
  approvalId: z.string().min(1),
}).strict();

export const ApprovalListInput = z.object({
  status: z.array(z.enum(['pending', 'approved', 'denied', 'expired', 'executed', 'failed', 'carrying-out', 'cancelled'])).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export const ApprovalCancelInput = z.object({
  approvalId: z.string().min(1),
  reason: z.string().max(500).optional(),
}).strict();

// next-UX P2 goals — observation tools (goal_list / goal_get / goal_hub) + the one write the agent has:
// project_propose (D-GOAL-7). The agent reads goals to align + report progress, and may PROPOSE a goal
// that lands as 'proposed' for a human to ALIGN — it never activates, edits, or closes one (those stay
// human-driven). Routes are member-scoped + RLS-fenced server-side.
export const GoalListInput = z.object({
  status: z.enum(['proposed', 'active', 'blocked', 'done', 'abandoned']).optional(),
  parent: z.string().min(1).optional(), // "root" = top-level only, or a goal id = that goal's sub-goals
}).strict();

export const GoalGetInput = z.object({
  goalId: z.string().min(1),
}).strict();

export const GoalHubInput = z.object({
  goalId: z.string().min(1),
}).strict();

// D-GOAL-7 — the bidirectional front door. An agent (typically the Oracle) PROPOSES a goal; it lands as
// status='proposed' in the ALIGN gate for a human to confirm — the agent never activates it. The
// optional `metric` lets the proposal suggest HOW success is measured (validated server-side). The
// boundary (guardrails/budget) is a human governance act and is intentionally NOT proposable here.
export const ProjectProposeInput = z.object({
  title: z.string().min(1).max(255).describe('Short outcome title, e.g. "Cut support backlog to <50 open".'),
  detail: z.string().max(4000).optional().describe('Why this matters / context for the human aligning it.'),
  charter: z.record(z.unknown()).optional().describe('Objective + success criteria (free object) — the ALIGN-gate charter.'),
  metric: z.object({
    key: z.string().min(1).max(120),
    label: z.string().min(1).max(120),
    target: z.number().finite(),
    comparator: z.enum(['>=', '<=', '==']),
    source: z.enum(['tasks_done', 'tasks_total', 'cost_usd_cents', 'workflow_runs', 'approvals', 'learnings', 'manual']),
    unit: z.string().max(24).nullable().optional(),
    baseline: z.number().finite().nullable().optional(),
  }).strict().optional().describe('The suggested outcome metric — the goal\'s measurable destination.'),
}).strict();

// AGENT-TOOL-PLANE.md §13 Phase 15 — `ask_user` adaptive elicitation.
// Composite `schema` uses JSON Schema (D-ASK-1). `.superRefine()` enforces inputType-specific
// requirements at the Zod boundary so the handler never sees a malformed shape — the LLM gets
// a typed `[validation_failed]` envelope back instead of a runtime error.
const CHOICE_INPUT_TYPES = new Set(['select', 'multiselect', 'checkbox', 'exclusive']);
const WizardStepShape = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(80),
  question: z.string().min(1).max(500).optional(),
  input_type: z.enum(['text', 'select', 'multiselect', 'checkbox', 'exclusive']),
  options: z.array(z.object({
    value: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
  })).min(2).max(16).optional(),
  default_value: z.union([z.string(), z.array(z.string())]).optional(),
  placeholder: z.string().optional(),
}).strict();
export const AskUserInput = z.object({
  question: z.string().min(1).max(1000)
    .describe('The question shown to the operator. One or two lines max.'),
  inputType: z.enum(['text', 'select', 'multiselect', 'checkbox', 'exclusive', 'composite', 'wizard'])
    .describe('Which input control. text=single-line; select=dropdown; multiselect/checkbox=tick-multiple; exclusive=radio chips (2-4 options); composite=single-page JSON-Schema form; wizard=multi-step form with numbered tabs + Prev/Next/Submit.'),
  options: z.array(z.object({
    value: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
  })).min(2).max(16).optional()
    .describe('Choice catalog for select/multiselect/checkbox/exclusive — min 2, max 16. REQUIRED for those inputTypes; omit for text/composite/wizard.'),
  defaultValue: z.union([z.string(), z.array(z.string())]).optional()
    .describe('Pre-fill the operator can confirm with one click — your best guess. String for text/select/exclusive; array for multiselect/checkbox; omit for composite/wizard (use schema/steps).'),
  schema: z.record(z.unknown()).optional()
    .describe('JSON Schema for inputType=composite. `properties` is the field map; per-field cap 8 enforced server-side.'),
  steps: z.array(WizardStepShape).min(2).max(8).optional()
    .describe('Step definitions for inputType=wizard. Each step is its own sub-question with its own input_type (text/select/multiselect/checkbox/exclusive) and its own options/default_value. REQUIRED for inputType=wizard; min 2 steps, max 8.'),
  timeoutSec: z.number().int().min(30).max(3600).optional()
    .describe('Seconds the widget waits before the ask expires (default 600 = 10min, max 3600).'),
  channelId: z.string().optional()
    .describe('Channel to render the widget into. Defaults to your situation header channel.'),
  threadId: z.string().optional()
    .describe('Thread root id when the question belongs inside an active thread; the user_answer comes back on this thread.'),
  // 🧭 AUTO MODEL ROUTING — routed model + effort so the elicitation's group-head row shows the
  // model badge like a send_message reply (see MODEL_BADGE_FIELDS).
  ...MODEL_BADGE_FIELDS,
}).strict().superRefine((data, ctx) => {
  // Each inputType has its own required-fields contract — enforce at parse time so the handler
  // body sees a structurally-correct shape and the LLM gets specific feedback on misuse.
  if (CHOICE_INPUT_TYPES.has(data.inputType)) {
    if (!data.options || data.options.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'],
        message: `inputType="${data.inputType}" requires \`options\` (min 2 choices).` });
    }
    if (data.schema) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'],
        message: `\`schema\` is only valid for inputType="composite", not "${data.inputType}".` });
    }
  } else if (data.inputType === 'composite') {
    if (!data.schema || typeof data.schema !== 'object') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'],
        message: 'inputType="composite" requires `schema` (JSON Schema with `properties`).' });
    } else {
      const properties = (data.schema as { properties?: unknown }).properties;
      if (!properties || typeof properties !== 'object' || Object.keys(properties as Record<string, unknown>).length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema', 'properties'],
          message: 'composite `schema.properties` must be a non-empty object.' });
      } else if (Object.keys(properties as Record<string, unknown>).length > 8) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema', 'properties'],
          message: 'composite `schema.properties` capped at 8 fields (D-ASK-1).' });
      }
    }
    if (data.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'],
        message: '`options` is not valid for inputType="composite"; use `schema.properties.<key>.enum` per field.' });
    }
  } else if (data.inputType === 'wizard') {
    if (!data.steps || data.steps.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps'],
        message: 'inputType="wizard" requires `steps` (min 2 steps, max 8).' });
    } else {
      const seen = new Set<string>();
      data.steps.forEach((step, i) => {
        if (seen.has(step.id)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps', i, 'id'],
            message: `step.id "${step.id}" is duplicated; ids must be unique across steps.` });
        }
        seen.add(step.id);
        if (CHOICE_INPUT_TYPES.has(step.input_type) && (!step.options || step.options.length < 2)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps', i, 'options'],
            message: `step "${step.id}" input_type="${step.input_type}" requires \`options\` (min 2 choices).` });
        }
      });
    }
    if (data.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'],
        message: '`options` is not valid for inputType="wizard"; each step declares its own `options`.' });
    }
    if (data.schema) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'],
        message: '`schema` is only valid for inputType="composite", not "wizard".' });
    }
    if (data.defaultValue) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultValue'],
        message: '`defaultValue` is not valid for inputType="wizard"; each step declares its own `default_value`.' });
    }
  } else /* text */ {
    if (data.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'],
        message: '`options` is not valid for inputType="text".' });
    }
    if (data.schema) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schema'],
        message: '`schema` is only valid for inputType="composite", not "text".' });
    }
  }
  // defaultValue type must match inputType expectations.
  if (data.defaultValue !== undefined) {
    const isArray = Array.isArray(data.defaultValue);
    const expectsArray = data.inputType === 'multiselect' || data.inputType === 'checkbox';
    if (expectsArray && !isArray) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultValue'],
        message: `defaultValue for inputType="${data.inputType}" must be an array of strings.` });
    } else if (!expectsArray && isArray) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultValue'],
        message: `defaultValue for inputType="${data.inputType}" must be a string, not an array.` });
    }
  }
});

// ── CHANNEL ADMIN ─────────────────────────────────────────────────────────────
// Per-field `.describe()` lands in the JSON Schema the LLM reads — load-bearing because
// frontier-LLM priors for "create channel" default to Slack-style {name, topic}. The
// `title`/`memberIds` field names ARE the contract; describe them so the model picks them
// on the first try instead of failing Zod validation + retrying.
export const ChannelCreateInput = z.object({
  title: z.string().min(1)
    .describe('Kebab-case channel label, e.g. "email-digest" or "deploy-plan" (NOT `name`).'),
  memberIds: z.array(z.string())
    .describe('Array of agent ids (from agent_list) to add as members. Use [] for a solo channel — you can channel_member_add later. NOT a topic string.'),
  policy: z.record(z.unknown()).optional()
    .describe('Optional channel policy overrides (trigger/responder/maxFanout/wakeOnMention).'),
  reason: z.string().optional()
    .describe('Optional one-line rationale shown in the channel log.'),
}).strict();

// Shared field — channelId is the same shape + same anti-prior across the channel family
// (the LLM tends to pass the title back as `channelId`; describe shoves it toward the id).
const ChannelIdField = z.string().min(1)
  .describe('Channel id (from channel_list or your situation header) — the UUID/slug you joined. NOT the title.');

export const ChannelMemberAddInput = z.object({
  channelId: ChannelIdField,
  memberIds: z.array(z.string())
    .describe('Agent ids to ADD (from agent_list). Merges with current members — never wipes. NOT names.'),
}).strict();

export const ChannelMemberRemoveInput = z.object({
  channelId: ChannelIdField,
  memberIds: z.array(z.string())
    .describe('Agent ids to REMOVE (from agent_list). NOT names.'),
}).strict();

export const JoinChannelInput = z.object({
  channelId: ChannelIdField,
}).strict();

export const LeaveChannelInput = z.object({
  channelId: ChannelIdField,
}).strict();

export const ChannelArchiveInput = z.object({
  channelId: ChannelIdField,
}).strict();

export const ChannelPolicySetInput = z.object({
  channelId: ChannelIdField,
  trigger: z.enum(['all', 'mention', 'cascade']).optional()
    .describe('"all" = squad self-organizes on every post; "mention" = only @-mentioned wake; "cascade" = fan out.'),
  responder: z.enum(['all', 'lead']).optional()
    .describe('"lead" = channel lead triages first; "all" = everyone responds.'),
  maxFanout: z.number().int().optional()
    .describe('Cap on simultaneous wakeups when trigger is "all"/"cascade".'),
  wakeOnMention: z.enum(['lead', 'any']).optional()
    .describe('"lead" = only lead/operator mentions wake a resting member; "any" = any mention wakes.'),
}).strict();

// ── HIRING / WAKE ─────────────────────────────────────────────────────────────
export const RequestHelpInput = z.object({
  topic: z.string().min(1),
  skill: z.string().optional(),
  channelId: z.string().optional(),
}).strict();

export const RequestAgentInput = z.object({
  role: z.string().min(1).describe('SHORT role title — a clean display label like "Fullstack Dev" or "Designer", NOT a full job description. Kept concise (≤32 chars; longer titles are truncated to a short label). Put the detail — stack, focus, seniority — in `expertise` + `reason`.'),
  expertise: z.array(z.string()).optional().describe('The disciplines the new teammate needs, as short skill tags (e.g. ["React","Next.js","Postgres"]) — NOT prose. Becomes their capability tags + persona expertise, which help-routing and the agent_task selector match on. Prefer 3–7 concrete skills.'),
  reason: z.string().min(1).describe('One or two sentences for the operator\'s approval card: why the CURRENT work needs this discipline and what the new teammate will own. Be specific — this is what the operator reads to approve or deny.'),
  channelId: z.string().optional().describe('The channel the operator is reading — `channel.<id>` / group id from your situation header. The inline Approve/Deny hire card renders HERE; pass it so the operator sees the card in context instead of a default channel.'),
  messageId: z.string().optional().describe('The message id from your situation header that prompted this hire, so the Approve/Deny card threads onto the right message.'),
  thread: z.string().optional().describe('Optional thread rootId — keep the hire request inside an existing thread instead of posting at the channel root.'),
}).strict();

export const WakeAgentInput = z.object({
  agentId: z.string().min(1),
  reason: z.string().optional(),
}).strict();

// ── WORKFLOWS ─────────────────────────────────────────────────────────────────
export const WorkflowListInput = z.object({
  includeArchived: z.boolean().optional(),
}).strict();

export const WorkflowGetInput = z.object({
  workflowId: z.string().min(1),
}).strict();

export const WorkflowProposeInput = z.object({
  specYaml: z.string().optional(),
  specJson: z.record(z.unknown()).optional(),
  rationale: z.string().optional(),
  channelId: z.string().optional(),
  thread: z.string().optional(),
}).strict();

export const WorkflowUpdateInput = z.object({
  workflowId: z.string().min(1),
  specYaml: z.string().optional(),
  specJson: z.record(z.unknown()).optional(),
  rationale: z.string().optional(),
  channelId: z.string().optional(),
  thread: z.string().optional(),
}).strict();

export const WorkflowRunInput = z.object({
  workflowId: z.string().min(1),
  inputs: z.record(z.unknown()).optional(),
  reason: z.string().optional(),
  channelId: z.string().optional(),
  thread: z.string().optional(),
  // NDB-2 — auto-injected + always overwritten by the worker (asTools goalId branch): the run
  // attributes to the turn's goal (workflow_run.goal_id), and its board_task steps inherit it.
  goalId: z.string().optional(),
}).strict();

export const WorkflowRunInspectInput = z.object({
  runId: z.string().min(1),
  includeStepOutputs: z.boolean().optional(),
}).strict();

export const WorkflowRunResumeInput = z.object({
  runId: z.string().min(1),
}).strict();

export const WorkflowArchiveInput = z.object({
  workflowId: z.string().min(1),
}).strict();

// ── MEMORY (private — this agent's notes) ─────────────────────────────────────
export const MemorySearchInput = z.object({
  query: z.string().min(1),
  kinds: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

export const MemoryRecordInput = z.object({
  content: z.string().min(1),
  kind: z.enum(['fact', 'preference', 'fix', 'insight']).optional(),
  tags: z.array(z.string()).optional(),
  // NDB-2 — auto-injected + always overwritten by the worker (asTools goalId branch): the recorded
  // learning attributes to the turn's goal (knowledge_item.goal_id → goal learnings rollup).
  goalId: z.string().optional(),
}).strict();

export const MemoryPromoteInput = z.object({
  ref: z.string().min(1),
  rationale: z.string().min(1),
  evidence: z.string().optional(),
}).strict();

export const MemoryListInput = z.object({
  kinds: z.array(z.string()).optional(),
}).strict();

export const MemoryRetireInput = z.object({
  id: z.string().min(1),
  reason: z.string().optional(),
}).strict();

// ── KNOWLEDGE (team canon) ────────────────────────────────────────────────────
export const KnowledgeSearchInput = z.object({
  query: z.string().min(1),
  kinds: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

export const KnowledgeSkillCreateInput = z.object({
  name: z.string().min(1),
  description: z.string().min(20),
  body: z.string().min(1),
  gotchas: z.array(z.string()).optional(),
  verified: z.boolean().optional(),
}).strict();

export const KnowledgeGetInput = z.object({
  id: z.string().min(1),
}).strict();

export const KnowledgeListInput = z.object({
  kinds: z.array(z.string()).optional(),
}).strict();

export const KnowledgeGotchaAddInput = z.object({
  skill: z.string().min(1),
  gotcha: z.string().min(1),
}).strict();

// ── REFLECT ───────────────────────────────────────────────────────────────────
// `check`/`act` are the exact shapes kbRetro (index.ts) reads — typed + named so the model passes
// objects, not a stringified `check` or invented keys. PDCA field names carry the rest; only the
// two non-obvious shapes get a description (eager tool — every token rides the cache prefix).
export const RetroInput = z.object({
  task: z.string().min(1),
  outcome: z.enum(['success', 'partial', 'failed']),
  plan: z.string().optional(),
  did: z.string().optional(),
  check: z.object({
    worked: z.array(z.string()).optional(),
    failed: z.array(z.string()).optional(),
    struggles: z.array(z.string()).optional(),
    limitations: z.array(z.string()).optional(),
  }).strict().describe('Object (NOT a JSON string) of bullet arrays; at least one dimension. Cite real signal — a test/QA result, acceptance criteria, the board.'),
  act: z.array(z.object({
    action: z.string().min(1),
    owner: z.string().optional(),
    due: z.string().optional(),
  }).strict()).optional().describe('Owned, dated follow-up items.'),
  escalate: z.string().optional(),
}).strict();

// ── PERSONA ───────────────────────────────────────────────────────────────────
export const PersonaUpdateInput = z.object({
  identityText: z.union([z.string(), z.null()]).optional()
    .describe('The operator-editable identity text ("who you are"). Pass null to clear; omit to leave unchanged.'),
  patch: z.record(z.unknown()).optional()
    .describe('JSON object of persona JSONB keys to set (merge by default). Pass {"_field": null} to delete a key only if replace=true.'),
  agentId: z.string().optional().describe('Target agent UUID. Omit to update YOUR OWN persona.'),
  replace: z.boolean().optional().describe('When true, REPLACE the whole persona JSONB with `patch`. Default false = merge. Does NOT affect identityText.'),
  provider: z.enum(['anthropic', 'openai', 'google', 'deepseek']).optional()
    .describe('Switch which LLM connector this agent runs on (maps to an engine+model lane). Unlike identityText/patch (hot-reload), this RECREATES the session. The workspace must have that connector active.'),
  reason: z.string().min(1).describe('One-sentence operator-paraphrase for the audit log.'),
}).strict();

// ── FLEET MANAGEMENT (Oracle-only — D-PERS-7 authority) ───────────────────────
// NomiOracle's "full tool belt": rename/retitle (agent_update), pause/resume the
// fleet (agent_lifecycle), and permanently remove a teammate (agent_delete). The
// MCP enforces Oracle-only; runtime-api owns the Docker/NATS teardown; agents-api
// owns the durable row. Self-targeting is refused at the handler.
export const AgentUpdateInput = z.object({
  agentId: z.string().min(1).describe('Target teammate UUID (from agent_list / the roster).'),
  name: z.string().optional().describe('New DISPLAY name (the teammate\'s person-like name, e.g. "Max"). 2–100 chars, letters/numbers/spaces/hyphens. Omit to leave unchanged.'),
  role: z.string().optional().describe('New job TITLE / role badge (e.g. "Fullstack Dev"). Kept concise — a long title is truncated to a clean ≤32-char label. Omit to leave unchanged.'),
  reason: z.string().min(1).describe('One-sentence why, for the audit log.'),
}).strict();

export const AgentLifecycleInput = z.object({
  agentId: z.string().min(1).describe('Target teammate UUID (from agent_list / the roster).'),
  action: z.enum(['stop', 'start', 'standby', 'wake']).describe('standby = put to sleep (instant, container stays — cheap to resume); wake = resume from standby; stop = release the session/container (status→stopped); start = re-provision a stopped teammate.'),
  reason: z.string().optional().describe('Optional one-sentence why, for the audit log.'),
}).strict();

export const AgentDeleteInput = z.object({
  agentId: z.string().min(1).describe('Target teammate UUID (from agent_list / the roster). Cannot be yourself.'),
  reason: z.string().min(1).describe('One-sentence why this teammate is being removed, for the audit log.'),
  confirm: z.literal(true).describe('Must be exactly `true`. Guards an IRREVERSIBLE hard delete — the sandbox is torn down and the agent row is dropped permanently (chat history, ledger and files go with it). There is no undo.'),
}).strict();

// ── Mutating-tool registry (Phase 8 idempotency-key contract) ────────────────
// Tools that change state (create/update/delete/send/post/wake/archive/etc.) — every one of
// these gets `idempotencyKey` injected into its schema by withDedup() below. Read-only tools
// (search/list/get/describe + query_oracle which is a query) don't need it.
const MUTATING_TOOLS = new Set([
  'send_message', 'say', 'raise_hand',
  'board_task_create', 'board_task_update', 'board_task_claim', 'board_artifact_share',
  // APPROVAL-FLOW-REDESIGN v0.2 Phase ε — 5-verb tool family (D-AP-11). The
  // legacy `request_approval` / `resolve_approval` names are RENAMED to the
  // namespace-first form (`approval_request` / `approval_resolve`) per the
  // AGENT-TOOL-PLANE §3 verb-first family pattern. No back-compat aliases —
  // existing agent code reads the new tool descriptions on startup.
  'approval_request', 'approval_resolve', 'approval_cancel',
  'channel_create', 'channel_member_add', 'channel_member_remove', 'join_channel', 'leave_channel',
  'channel_archive', 'channel_policy_set',
  'request_help', 'request_agent', 'wake_agent',
  // Oracle fleet-management belt (NomiOracle).
  'agent_update', 'agent_lifecycle', 'agent_delete',
  'workflow_propose', 'workflow_update', 'workflow_run', 'workflow_run_resume', 'workflow_archive',
  'memory_record', 'memory_promote', 'memory_retire',
  'knowledge_skill_create', 'knowledge_gotcha_add',
  'record_create', 'record_bulk_create', 'record_update', 'record_link', 'record_comment',
  'invoice_create', 'invoice_import', 'invoice_send', 'invoice_record_payment', 'invoice_void', 'invoice_credit_note',
  'agenda_create_event', 'agenda_reschedule', 'agenda_cancel',
  'retro', 'persona_update', 'connector_suggest',
  'widget_post', 'widget_update',
]);

function withDedup<T extends z.ZodRawShape>(s: z.ZodObject<T>): z.ZodObject<T & { idempotencyKey: typeof IdempotencyKey }> {
  return s.extend({ idempotencyKey: IdempotencyKey }) as z.ZodObject<T & { idempotencyKey: typeof IdempotencyKey }>;
}

// ── B1 Records plane (RECORDS-PLANE-SPEC §8) — governed typed-record tools ──
// HTTP clients of the workspaces-api records routes (under the agent JWT). Writes are
// `data`-risk → executed + audited server-side; reads are free. Money never moves here.
export const RecordQueryInput = z.object({
  object_type: z.string().min(1).describe('Registered object_type key (e.g. "contact").'),
  filter: z.array(z.string()).max(10).optional().describe('Equality filters as "field:value" on promoted (sortable/filterable) fields, e.g. "tier:pro".'),
  sort: z.string().optional().describe('A promoted field to sort by.'),
  dir: z.enum(['asc', 'desc']).optional().describe('Sort direction (default asc).'),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().optional().describe('Opaque keyset cursor from a prior page (`nextCursor`).'),
}).strict();
// F3 Context Model — the projection read (project(graph, scope)). Agents read their CLAMPED
// awareness here; they never touch the raw graph. Your lens is the contexts you're granted (or the
// topic record's contexts); personal/sensitive contexts are owner-only and never appear.
export const ContextProjectInput = z.object({
  topic: z.string().min(1).optional().describe('A record id to anchor on — your lens becomes the contexts that record belongs to, walk-clamped from it. Omit for your full granted breadth.'),
  contexts: z.array(z.string()).max(50).optional().describe('Optionally NARROW to specific context ids (only within what you are granted; can never widen).'),
  depth: z.enum(['coarse', 'entities', 'items', 'facts']).optional().describe('coarse=counts · entities=nodes · items=relationships · facts=+ the raw fact values/provenance. Default items.'),
  sensitivity: z.enum(['normal', 'financial', 'personal', 'sensitive']).optional().describe('The sensitivity ceiling you ask for. personal/sensitive are owner-only — an agent never sees them.'),
  temporal: z.enum(['current', 'history']).optional().describe('current = the live graph · history = incl. superseded edges. Default current.'),
}).strict();
export const RecordCreateInput = z.object({
  object_type: z.string().min(1).describe('Registered object_type key the record belongs to.'),
  fields: z.record(z.unknown()).describe('Record fields, validated against the object_type schema.'),
  status: z.string().optional().describe('Optional lifecycle status slot (per-type meaning).'),
}).strict();
export const RecordBulkCreateInput = z.object({
  object_type: z.string().min(1).describe('Registered object_type key the rows belong to.'),
  rows: z.array(z.record(z.unknown())).min(1).max(1000)
    .describe('One fields object per record (each validated against the type schema). Best-effort: valid rows land, invalid ones come back with index + reason.'),
}).strict();
export const RecordUpdateInput = z.object({
  object_type: z.string().min(1),
  record_id: z.string().min(1).describe('The record id to patch.'),
  fields: z.record(z.unknown()).describe('Replacement fields (validated against the object_type schema).'),
}).strict();
export const RecordLinkInput = z.object({
  op: z.enum(['add', 'remove']).describe('`add` creates the typed edge (idempotent); `remove` deletes it.'),
  object_type: z.string().min(1).describe('object_type of the FROM record (URL anchor for the route).'),
  relation_kind: z.string().min(1).max(64).describe('Edge label, e.g. "works_at", "invoice_of".'),
  record_id: z.string().min(1).describe('FROM record id.'),
  to_record_id: z.string().min(1).describe('TO record id (must be in this workspace).'),
}).strict();
export const RecordCommentInput = z.object({
  object_type: z.string().min(1),
  record_id: z.string().min(1).describe('The record whose timeline gets the comment.'),
  body: z.string().min(1).max(4000).describe('Comment text appended to the record timeline.'),
}).strict();
export const RecordGetInput = z.object({
  object_type: z.string().min(1).describe('object_type key (URL anchor for the route).'),
  record_id: z.string().min(1).describe('The record id to fetch in full.'),
}).strict();
export const RecordDescribeInput = z.object({
  object_type: z.string().min(1).describe('The registered object_type key whose field schema you want.'),
}).strict();

// ── Invoicing engine (INVOICING-ENGINE-SPEC §9) — agents drive the native invoicing engine. Invoices
// are MANAGED records (record_create is rejected for them), so these dedicated tools are the write door.
// Money is integer MINOR units (cents). Listing/reading the grid is record_query/record_get on
// object_type 'invoice'/'estimate'; these own the lifecycle writes.
export const InvoiceCreateInput = z.object({
  customer_name: z.string().min(1).describe('Who the invoice is billed to.'),
  currency: z.string().min(1).max(3).describe('ISO-4217 currency code, e.g. EUR, USD.'),
  lines: z.array(z.object({
    description: z.string().min(1),
    quantity: z.number().describe('Units (may be fractional, e.g. 1.5 hours).'),
    unit_price_minor: z.number().int().describe('Unit price in MINOR units (cents). NET / pre-tax — VAT is added on top (see tax_rate_percent).'),
    tax_rate_percent: z.number().optional().describe('VAT/sales-tax rate %, e.g. 20. OMIT it and the seller/workspace STANDARD VAT is applied automatically — a bare amount ("invoice €4,000 for consulting") is the NET fee, so the result is €4,000 + VAT and that is CORRECT. The result shows the subtotal + tax + total breakdown — REPORT the VAT-inclusive total with its VAT line and proceed; do NOT stop to re-confirm or re-issue on a clear bill+send request. Pass 0 only for a genuinely tax-exempt line, or set the explicit rate. Treat the amount as VAT-INCLUSIVE only if the operator said "all-in" / "incl. VAT".'),
  }).strict()).min(1).describe('One object per line item.'),
  discount_minor: z.number().int().optional().describe('Invoice-level discount in minor units.'),
  terms: z.string().optional().describe('Payment terms text, e.g. "Net 30".'),
  notes: z.string().optional(),
  due_in_days: z.number().int().min(0).optional().describe('Net terms in days → due date = issue + this (default 30).'),
  finalize: z.boolean().optional().describe('true → immediately finalize (assign the gapless INV- number + issue/due dates) — use it for a clear "bill and send" so you finalize + send in ONE pass with the standard VAT (then report the VAT-inclusive total); don\'t draft-and-ask on a clear directive. Default false = an editable draft (review-first only). A finalized invoice CANNOT be edited, and re-issuing BURNS a gapless INV- number — so if you must replace a finalized invoice, VOID the superseded one (do not abandon it).'),
  allow_duplicate: z.boolean().optional().describe('Default false. The engine DEDUPES: an identical non-void invoice (same customer + currency + lines) already present is RETURNED instead of minting a twin. Set true only to deliberately issue a second identical invoice.'),
}).strict();
// IMPORT an existing/external invoice (a PDF, a paper invoice, a migration) faithfully — keeps its OWN
// number + original dates + already-paid status, does NOT draw the gapless INV- series. Distinct from
// invoice_create (which mints a NEW invoice dated today). Use for "import this invoice into the system".
export const InvoiceImportInput = z.object({
  number: z.string().min(1).describe('The invoice\'s OWN number exactly as printed on the source (e.g. "2026-5"). Preserved verbatim — NOT a gapless INV- number. Idempotent: re-importing the same number returns the existing record.'),
  customer_name: z.string().min(1).describe('Who the invoice was billed to.'),
  currency: z.string().min(1).max(3).describe('ISO-4217 currency code, e.g. EUR, USD.'),
  lines: z.array(z.object({
    description: z.string().min(1),
    quantity: z.number(),
    unit_price_minor: z.number().int().describe('Unit price in MINOR units (cents).'),
    tax_rate_percent: z.number().optional().describe('VAT/sales-tax rate %, e.g. 20.'),
  }).strict()).min(1).describe('One object per line item, mirroring the source document.'),
  discount_minor: z.number().int().optional(),
  terms: z.string().optional(),
  notes: z.string().optional(),
  issue_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Original issue date (ISO YYYY-MM-DD) as printed. Defaults to today only if absent.'),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Original due date (ISO YYYY-MM-DD). Defaults to issue + net terms when absent.'),
  due_in_days: z.number().int().min(0).optional().describe('Net terms in days — used to derive due_date only when due_date is absent.'),
  paid_amount_minor: z.number().int().min(0).optional().describe('Amount ALREADY paid, in MINOR units — recorded as a cleared payment so the imported balance + paid/partial status are correct (0/absent = unpaid).'),
  paid_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('When it was paid (ISO YYYY-MM-DD); defaults to the issue date.'),
  source: z.string().optional().describe('Provenance, e.g. "pdf", "csv".'),
}).strict();
export const InvoiceSendInput = z.object({
  invoice_id: z.string().min(1).describe('The invoice to send — its `id` (UUID) or its INV- number. Must be finalized first.'),
  to: z.string().min(1).describe('Recipient email address.'),
}).strict();
export const InvoiceRecordPaymentInput = z.object({
  invoice_id: z.string().min(1).describe('The invoice — its `id` (UUID) or its INV- number.'),
  amount_minor: z.number().int().describe('Payment amount in MINOR units (cents).'),
  method: z.string().optional().describe('card | bank_transfer | stripe | cash | check | other.'),
  reference: z.string().optional().describe('Bank reference / external payment id.'),
}).strict();
export const InvoiceGetInput = z.object({
  invoice_id: z.string().min(1).describe('The invoice to fetch in full (lines, payments, totals) — its `id` (UUID) or its INV- number.'),
}).strict();
// VOID an invoice with NO cleared payments (draft/finalized/sent) — the gapless-correct cancel for one
// issued in error or being replaced (its INV- number stays accounted-for, not abandoned). An invoice WITH
// payments can't be voided → use invoice_credit_note.
export const InvoiceVoidInput = z.object({
  invoice_id: z.string().min(1).describe('The invoice to void — its `id` (UUID) or its INV- number.'),
  reason: z.string().optional().describe('Why it is being voided (audit trail), e.g. "issued in error", "superseded by INV-…".'),
}).strict();
// CREDIT-NOTE the gapless-correct reversal for a finalized/paid invoice — mints its own CN- number linked
// to the invoice. A FULL credit (= the invoice total) voids it; a PARTIAL credit reduces the balance owed.
export const InvoiceCreditNoteInput = z.object({
  invoice_id: z.string().min(1).describe('The invoice to credit — its `id` (UUID) or its INV- number.'),
  amount_minor: z.number().int().min(1).describe('Credit amount in MINOR units (cents). Equal to the invoice total → a full credit (voids it); less → a partial credit.'),
  reason: z.string().optional().describe('Why the credit is issued (audit trail), e.g. "overbilled", "goodwill", "returned".'),
}).strict();

// ── Agenda (time plane, AGENDA-SURFACE.md §3) — HTTP clients of the agenda routes ──
// Reads (query) are free; writes go through the outbound AgendaGate server-side. A create with
// no `calendar` is a NATIVE block (workspace-local, the safe default for agent-authored time);
// a `calendar` makes a real provider event (gated outbound — may require human approval).
export const AgendaQueryInput = z.object({
  from: z.string().min(1).describe('ISO-8601 window start (inclusive).'),
  to: z.string().min(1).describe('ISO-8601 window end (exclusive). Window must be ≤ 186 days.'),
  kinds: z.array(z.enum(['event', 'scheduled_run', 'wake', 'approval_due', 'reminder', 'deadline', 'digest']))
    .optional().describe('Restrict to these item kinds (default: all).'),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().optional().describe('Opaque keyset cursor from a prior page (`nextCursor`).'),
}).strict();
export const AgendaCreateEventInput = z.object({
  title: z.string().min(1).describe('Event title.'),
  startsAt: z.string().optional().describe('ISO-8601 start (required unless `allDay` with `startsOn`).'),
  endsAt: z.string().optional().describe('ISO-8601 end.'),
  allDay: z.boolean().optional(),
  startsOn: z.string().optional().describe('YYYY-MM-DD for an all-day event.'),
  calendar: z.string().optional().describe('Omit → a NATIVE block (workspace-local, no invite). A provider calendar id → a real event (gated outbound; with external attendees it requires human approval).'),
  attendees: z.array(z.string()).optional().describe('Attendee emails (provider events only).'),
}).strict();
export const AgendaRescheduleInput = z.object({
  eventId: z.string().min(1).describe('The event id to move (a native block id, or the provider event id when `calendar` is set).'),
  startsAt: z.string().min(1).describe('New ISO-8601 start.'),
  endsAt: z.string().optional().describe('New ISO-8601 end.'),
  calendar: z.string().optional().describe('Set to the provider calendar id to move a REAL provider event (events.patch, gated outbound); omit for a native block.'),
}).strict();
export const AgendaCancelInput = z.object({
  eventId: z.string().min(1).describe('The event id to cancel (a native block id → soft tombstone; or the provider event id when `calendar` is set).'),
  calendar: z.string().optional().describe('Set to the provider calendar id to delete a REAL provider event (events.delete, gated outbound); omit for a native block.'),
}).strict();
export const AgendaFindFreeInput = z.object({
  from: z.string().min(1).describe('ISO-8601 window start.'),
  to: z.string().min(1).describe('ISO-8601 window end (window ≤ 186 days).'),
  durationMins: z.number().int().min(1).describe('Minimum free-slot length in minutes.'),
  withinStartMin: z.number().int().min(0).max(1440).optional().describe('Restrict to a daily working window — start, in UTC minutes from midnight.'),
  withinEndMin: z.number().int().min(0).max(1440).optional().describe('Daily working window end, UTC minutes from midnight.'),
}).strict();

// ── next-UX W-4 — custom agent-authored "living" widgets ────────────────────
// `widget_post` emits YOUR OWN addressable widget (built from the rich block-views);
// `widget_update` re-projects the same widget by id. A block is any {type, …} object
// from the widget block-view set (text · markdown · table · chart · diagram · file ·
// image · progress · section · …); the frontend BlockKitRenderer is the schema authority.
const WidgetBlock = z.object({ type: z.string() }).passthrough();
export const WidgetPostInput = z.object({
  blocks: z.array(WidgetBlock).min(1).describe('The widget content — an array of block objects, each with a string `type`.'),
  display: z.enum(['inline', 'panel', 'full']).optional().describe("Render target: 'inline' (default, in the message), 'panel' (opens in the side WidgetPane), or 'full'."),
  channelId: z.string().optional().describe('Channel to post into (default channel.global).'),
  threadId: z.string().optional().describe('Keep the widget inside an existing thread.'),
  text: z.string().optional().describe('Fallback text shown where the widget can\'t render.'),
  // 🧭 AUTO MODEL ROUTING — routed model + effort so a standalone widget post's group-head row shows
  // the model badge (see MODEL_BADGE_FIELDS).
  ...MODEL_BADGE_FIELDS,
}).strict();
// Delta: replace ONE block by its 0-based position in the widget you posted.
const WidgetPatchEntry = z.object({
  index: z.number().int().min(0).describe('0-based index of the block to replace.'),
  block: WidgetBlock.describe('The replacement block.'),
}).strict();
// NOTE: stays a plain ZodObject (no `.refine`) — widget_update is a mutating tool, so
// the SCHEMAS builder wraps it with `withDedup().extend({idempotencyKey})`, which a
// ZodEffects (what `.refine` returns) doesn't support. "At least one of blocks/patch/
// append" is enforced in the handler (applyWidgetUpdate), which returns a clear error.
export const WidgetUpdateInput = z.object({
  widgetId: z.string().min(1).describe('The id returned by a prior widget_post.'),
  // Three update shapes — supply one. `blocks` = FULL replace; `patch` + `append` =
  // DELTA (stream changes without re-sending the whole widget).
  blocks: z.array(WidgetBlock).min(1).optional().describe('FULL replace — the complete new block set (replaces everything).'),
  patch: z.array(WidgetPatchEntry).min(1).optional().describe('DELTA — replace specific blocks by index (send ONLY what changed: a status line, a metric, a progress bar).'),
  append: z.array(WidgetBlock).min(1).optional().describe('DELTA — push new blocks onto the end (stream rows into a table/log without re-sending prior rows).'),
}).strict();

// Two-way binding Phase 1 — read the operator's IN-PROGRESS input for a widget you posted (a form /
// stepper they are filling but have not yet submitted). Read-only; cheap; no LLM cost to capture.
export const WidgetDraftGetInput = z.object({
  widgetId: z.string().min(1).describe('The id returned by a prior widget_post / widget you are awaiting input on.'),
}).strict();

// OPERATOR-NOTIFY — deliberately notify the human operator out-of-band (their inbox +
// browser push + email, per their notification settings). For "tell the operator
// something" WITHOUT needing a reply — vs approval_request (needs a decision), ask_user
// (needs an answer), or a plain channel message (in-app only, no push/email).
export const NotifyOperatorInput = z.object({
  message: z.string().min(1).max(500).describe('The one-line notice the operator receives (push/email title).'),
  priority: z.enum(['low', 'normal', 'high']).optional().describe('high breaks through quiet hours; default normal.'),
  deepLink: z.string().max(500).optional().describe('In-app path to open from the notification, e.g. "/manage/connectors".'),
}).strict();

const RAW_SCHEMAS = {
  send_message: SendMessageInput,
  notify_operator: NotifyOperatorInput,
  say: SayInput,
  read_channel: ReadChannelInput,
  read_thread: ReadThreadInput,
  agent_list: AgentListInput,
  agent_describe: AgentDescribeInput,
  channel_list: ChannelListInput,
  connector_list: ConnectorListInput,
  connector_binding_list: ConnectorBindingListInput,
  mandate_list: MandateListInput,
  autonomy_get: AutonomyGetInput,
  killswitch_get: KillswitchGetInput,
  cost_query: CostQueryInput,
  connector_revoke: ConnectorRevokeInput,
  record_view: RecordViewInput,
  record_schema: RecordSchemaInput,
  module_manage: ModuleManageInput,
  external_agent_manage: ExternalAgentManageInput,
  autonomy_propose: AutonomyProposeInput,
  member_manage: MemberManageInput,
  workspace_update: WorkspaceUpdateInput,
  connector_suggest: ConnectorSuggestInput,
  capability_resolve: CapabilityResolveInput,
  connector_actions: ConnectorActionsInput,
  query_oracle: QueryOracleInput,
  board_task_create: BoardTaskCreateInput,
  board_task_update: BoardTaskUpdateInput,
  board_task_list: BoardTaskListInput,
  board_task_get: BoardTaskGetInput,
  board_task_claim: BoardTaskClaimInput,
  board_artifact_share: BoardArtifactShareInput,
  raise_hand: RaiseHandInput,
  // APPROVAL-FLOW-REDESIGN v0.2 Phase ε — 5-verb canonical tool family.
  approval_request: RequestApprovalInput,
  approval_resolve: ResolveApprovalInput,
  approval_get: ApprovalGetInput,
  approval_list: ApprovalListInput,
  approval_cancel: ApprovalCancelInput,
  goal_list: GoalListInput,
  goal_get: GoalGetInput,
  goal_hub: GoalHubInput,
  project_propose: ProjectProposeInput,
  channel_create: ChannelCreateInput,
  channel_member_add: ChannelMemberAddInput,
  channel_member_remove: ChannelMemberRemoveInput,
  join_channel: JoinChannelInput,
  leave_channel: LeaveChannelInput,
  channel_archive: ChannelArchiveInput,
  channel_policy_set: ChannelPolicySetInput,
  request_help: RequestHelpInput,
  request_agent: RequestAgentInput,
  wake_agent: WakeAgentInput,
  agent_update: AgentUpdateInput,
  agent_lifecycle: AgentLifecycleInput,
  agent_delete: AgentDeleteInput,
  workflow_list: WorkflowListInput,
  workflow_get: WorkflowGetInput,
  workflow_propose: WorkflowProposeInput,
  workflow_update: WorkflowUpdateInput,
  workflow_run: WorkflowRunInput,
  workflow_run_inspect: WorkflowRunInspectInput,
  workflow_run_resume: WorkflowRunResumeInput,
  workflow_archive: WorkflowArchiveInput,
  memory_search: MemorySearchInput,
  memory_record: MemoryRecordInput,
  memory_promote: MemoryPromoteInput,
  memory_list: MemoryListInput,
  memory_retire: MemoryRetireInput,
  knowledge_search: KnowledgeSearchInput,
  knowledge_skill_create: KnowledgeSkillCreateInput,
  knowledge_get: KnowledgeGetInput,
  knowledge_list: KnowledgeListInput,
  knowledge_gotcha_add: KnowledgeGotchaAddInput,
  context_project: ContextProjectInput,
  record_query: RecordQueryInput,
  record_get: RecordGetInput,
  record_describe_type: RecordDescribeInput,
  record_create: RecordCreateInput,
  record_bulk_create: RecordBulkCreateInput,
  record_update: RecordUpdateInput,
  record_link: RecordLinkInput,
  record_comment: RecordCommentInput,
  invoice_create: InvoiceCreateInput,
  invoice_import: InvoiceImportInput,
  invoice_send: InvoiceSendInput,
  invoice_record_payment: InvoiceRecordPaymentInput,
  invoice_get: InvoiceGetInput,
  invoice_void: InvoiceVoidInput,
  invoice_credit_note: InvoiceCreditNoteInput,
  agenda_query: AgendaQueryInput,
  agenda_create_event: AgendaCreateEventInput,
  agenda_reschedule: AgendaRescheduleInput,
  agenda_cancel: AgendaCancelInput,
  agenda_find_free: AgendaFindFreeInput,
  widget_post: WidgetPostInput,
  widget_update: WidgetUpdateInput,
  widget_draft_get: WidgetDraftGetInput,
  retro: RetroInput,
  persona_update: PersonaUpdateInput,
  ask_user: AskUserInput,
} as const;

/** Lookup table the dispatcher uses to validate inputs at the boundary. Mutating tools (per
 *  MUTATING_TOOLS) get `idempotencyKey` automatically appended via withDedup(). Read-only tools
 *  stay bare. Tool names match the bare wire names declared in getToolsList(). */
export const SCHEMAS: Record<string, z.ZodType<any>> = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_SCHEMAS).map(([name, schema]) =>
      [name, MUTATING_TOOLS.has(name) ? withDedup(schema as z.ZodObject<z.ZodRawShape>) : schema],
    ),
  ),
);

/** Exported for the dispatcher's dedup wrapper — true when the tool is in MUTATING_TOOLS. */
export function isMutatingTool(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

/** CHAT-AGENT-PERF-DEEP §5.2 — pre-serialize every static tool's JSON Schema at module load so
 *  getToolsList() doesn't re-run zod-to-json-schema on every MCP tools/list request (was ~50–100ms
 *  for 60 tools × every engine handshake / hot-reload). SCHEMAS is frozen above so this snapshot
 *  stays valid for the process lifetime. New tools added to RAW_SCHEMAS are picked up at module
 *  load; tools added dynamically AFTER load are not — none today, but assert below catches that. */
if (!Object.isFrozen(SCHEMAS)) {
  throw new Error('SCHEMAS must be frozen before TOOL_SCHEMAS_SERIALIZED snapshots it');
}
export const TOOL_SCHEMAS_SERIALIZED: Readonly<Record<string, Record<string, unknown>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(SCHEMAS).map(([name, schema]) => [name, toJsonSchema(schema)]),
  ),
);

/** Validate input args against the named tool's Zod schema. Returns either `{ ok: true, data }`
 *  with the typed parsed input OR `{ ok: false, envelope }` with an MCP error envelope ready to
 *  return from callTool. Tools NOT in SCHEMAS pass through unchecked (back-compat during the
 *  Phase 4 rollout window — once every static tool is migrated, the absence becomes a CI fail). */
export function parseOrError(
  toolName: string,
  args: unknown,
): { ok: true; data: unknown } | { ok: false; envelope: { content: Array<{ type: 'text'; text: string }>; isError: true } } {
  const schema = SCHEMAS[toolName];
  if (!schema) return { ok: true, data: args ?? {} }; // unmigrated tool — pass through
  const parsed = schema.safeParse(args ?? {});
  if (parsed.success) return { ok: true, data: parsed.data };
  // Concise machine-tagged validation envelope. Format chosen so persona's VERBATIM ERROR
  // SURFACING discipline can quote the bracketed code: "[validation_failed] field: error; field: error".
  // Two taxonomy guards (CR-tool-error-taxonomy):
  //  1. Empty issue path (e.g. a strict-object "unrecognized key" error has path []) must NOT render
  //     a leading ": " — that produced the agent-hostile double colon "board_task_create: : ...".
  //  2. Zod's raw "Unrecognized key(s) in object: 'x'" is opaque; translate the unrecognized_keys
  //     issue into a clean, actionable hint naming the rejected field(s) and the tool.
  const issues = parsed.error.issues.map((i) => {
    if (i.code === 'unrecognized_keys') {
      const keys = Array.isArray((i as { keys?: string[] }).keys)
        ? (i as { keys: string[] }).keys.map((k) => `'${k}'`).join(', ')
        : 'unexpected field(s)';
      return `unexpected key(s) ${keys} — not accepted by ${toolName}`;
    }
    const path = i.path.join('.');
    return path ? `${path}: ${i.message}` : i.message;
  }).join('; ');
  return {
    ok: false,
    envelope: {
      content: [{ type: 'text' as const, text: `[validation_failed] ${toolName}: ${issues}` }],
      isError: true,
    },
  };
}
