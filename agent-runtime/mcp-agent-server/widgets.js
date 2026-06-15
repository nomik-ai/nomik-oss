'use strict';

/**
 * Widget builders — pure, side-effect-free Block Kit doc producers.
 *
 * Used by mcp-agent-server's `oracle.suggest_connector`, `workflow_propose`,
 * `workflow_run`, and `request_approval` tools. Extracted as a plain-JS module
 * (mcp-agent-server is outside the pnpm workspace) so doc-construction is
 * unit-testable without booting NATS.
 *
 * Doc shape matches the @nomik/widgets v1 dialect (packages/widgets/src/
 * types.ts: CardConnectBlock / CardWorkflowDiffBlock / CardWorkflowRunBlock /
 * CardApprovalBlock). The renderer host validates against the package's Zod
 * schema at the dialect boundary.
 *
 * Connector catalog lookup is the CALLER's job — `buildSuggestConnectorWidget`
 * takes (displayName, defaultMode) as parameters, not a `kind` enum, per
 * D-WARD-3: source-of-truth is workspaces-api/registry.ts, fetched at boot
 * (no static mirror here).
 */

const WIDGET_SCHEMA = 'nomik.widget.v1';
const DISMISS_PATH = '/v1/internal/widget-dismiss';

/**
 * Build the start-connect path the chat surface POSTs to when the user
 * clicks the connect card's primary CTA. Two shapes by auth mode:
 *  - oauth: /v1/workspaces/<wsId>/connectors/<kind>/oauth/start (returns
 *    the authorize URL the host opens in a popup)
 *  - api_key: /v1/workspaces/<wsId>/connectors/<kind>/connections (the
 *    host opens its paste modal; final payload POSTs back to this route)
 *
 * The renderer routes by `cta.mode`; the path here is the canonical
 * destination for analytics + audit log.
 */
function buildStartConnectPath(kind, workspaceId, mode) {
  if (mode === 'oauth') {
    return `/v1/workspaces/${workspaceId}/connectors/${kind}/oauth/start`;
  }
  return `/v1/workspaces/${workspaceId}/connectors/${kind}/connections`;
}

/**
 * Build a connect-card BlockKitDoc. Catalog lookup happens at the caller
 * (per D-WARD-3 the canonical catalog is fetched from workspaces-api at
 * boot; this builder is just a pure shape).
 *
 * @param {object} args
 * @param {string} args.kind         — Connector kind slug (e.g. 'stripe').
 * @param {string} args.displayName  — Human label ('Stripe', 'GitHub', …).
 * @param {string} args.defaultMode  — 'oauth' | 'api_key'.
 * @param {string} args.reason       — One-sentence justification the operator sees.
 * @param {string} args.workspaceId  — Active workspace UUID; used in actions.path.
 * @param {object} [opts]
 * @param {string} [opts.ref]        — Stable widget ref (default: time-based).
 * @returns {object} BlockKitDoc per @nomik/widgets v1.
 */
function buildSuggestConnectorWidget(args, opts = {}) {
  if (!args || typeof args !== 'object') {
    throw new Error('buildSuggestConnectorWidget: `args` required (object).');
  }
  const { kind, displayName, defaultMode, reason, workspaceId } = args;
  if (typeof kind !== 'string' || !kind.trim()) {
    throw new Error('buildSuggestConnectorWidget: `kind` required (string).');
  }
  if (typeof displayName !== 'string' || !displayName.trim()) {
    throw new Error('buildSuggestConnectorWidget: `displayName` required (string).');
  }
  if (defaultMode !== 'oauth' && defaultMode !== 'api_key') {
    throw new Error('buildSuggestConnectorWidget: `defaultMode` must be "oauth" or "api_key".');
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new Error('buildSuggestConnectorWidget: `reason` required (string).');
  }
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    throw new Error('buildSuggestConnectorWidget: `workspaceId` required (string).');
  }

  const ref = opts.ref || `suggest_connector.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
  const startConnectPath = buildStartConnectPath(kind, workspaceId, defaultMode);
  // W-5 — when the caller passes a stable `id`, the connect card is a LIVING widget: the
  // workspace's connector.activated/revoked subscriber flips its state IN PLACE (a v≥2
  // AGENT_WIDGETS write → `kind:'widget'` overlay) instead of posting a second card. The
  // doc-level `id` is the FE's hydrate + overlay key; `live` is the contract hint. Omitting
  // `id` keeps the legacy one-shot card (no in-place updates) for non-continuation callers.
  const id = opts.id ? String(opts.id) : undefined;

  return {
    schema: WIDGET_SCHEMA,
    source: { connector: kind, ref },
    ...(id ? { id, live: true } : {}),
    blocks: [{
      type: 'card.connect',
      connector: kind,
      displayName,
      reason: reason.trim(),
      cta: {
        action_id: 'start_connect',
        label: `Connect ${displayName}`,
        mode: defaultMode,
      },
      alt_cta: { action_id: 'dismiss', label: 'Not now' },
      // Phase 7 (Connector Plane, 2026-05-31) — explicit initial state. Renderer defaults to
      // 'idle' for pre-Phase-7 widgets (back-compat); emitting it here pins the contract.
      state: 'idle',
    }],
    actions: {
      start_connect: { method: 'POST', path: startConnectPath },
      dismiss: { method: 'POST', path: DISMISS_PATH },
    },
  };
}

// ── WS-WORKFLOWS Phase 3 widgets ────────────────────────────────────────────
//
// Producers in this module mint the BlockKitDocs that the @nomik/widgets
// renderer hosts on the chat surface. Schemas mirror packages/widgets/src/
// types.ts (`CardWorkflowDiffBlock`, `CardWorkflowRunBlock`) — the mcp-agent
// server is OUTSIDE the pnpm workspace so we re-state the shape here and let
// the renderer's Zod schemas validate at the boundary.

const PROPOSAL_RUN_ACTION = 'approve';
const PROPOSAL_REJECT_ACTION = 'reject';
const RUN_CANCEL_ACTION = 'cancel';

/** Compact summary line for a step kind — picked to be terse + scannable in
 *  the card. The renderer falls back to step.kind if `summary` is omitted, so
 *  this is best-effort. */
function summarizeStep(step) {
  if (!step || typeof step !== 'object') return undefined;
  if (step.kind === 'connector_action' && step.connector && step.action) {
    return `${step.connector} · ${step.action}`;
  }
  if (step.kind === 'agent_task' && step.agent) {
    const sel = step.agent.id || step.agent.role || step.agent.skill || step.agent.squad;
    return sel ? `agent → ${sel}` : 'agent task';
  }
  if (step.kind === 'wait' && step.until?.kind === 'duration') {
    return `wait ${step.until.value}`;
  }
  if (step.kind === 'sub_workflow' && step.workflow_id) {
    return `${step.workflow_id} v${step.version || '?'}`;
  }
  if (step.kind === 'emit_event' && step.subject) return step.subject;
  return undefined;
}

function toStepRows(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.map((s) => {
    const row = {
      step_id: String(s?.id || ''),
      kind: String(s?.kind || ''),
    };
    if (typeof s?.name === 'string' && s.name.length > 0) row.name = s.name;
    const summary = summarizeStep(s);
    if (summary) row.summary = summary;
    return row;
  });
}

/**
 * Build a card.workflow_diff BlockKitDoc for a freshly-proposed workflow.
 *
 * Approve PROMOTES the proposed version live (POST .../versions/:version/promote):
 * approved_version moves to it and the schedule/webhook trigger arms — this is the
 * actual activation, and it works for EVERY trigger kind (the old Approve→/workflow-runs
 * target 409'd for schedule/webhook/internal and only ever dispatched a one-off manual
 * run). Reject (POST .../versions/:version/reject) archives a brand-new never-approved
 * draft, or — for an edit to an already-running workflow — keeps the prior approved
 * version live (the old behavior wrongly archived the WHOLE workflow). The chat surface
 * routes both via the `actions` map; D64 keeps click events out of the agent's view.
 *
 * @param {object} spec       — Parsed WorkflowSpec the agent proposed.
 * @param {number} version    — Version number the server assigned at create.
 * @param {string} workspaceId — Workspace UUID for the actions endpoints.
 * @param {object} [opts]
 * @param {string} [opts.ref]   — Stable widget ref (default: time-based).
 * @param {'create'|'update'} [opts.change='create']
 * @param {Array}  [opts.currentSteps] — When `change === 'update'`, the
 *                                       previous version's step rows so the
 *                                       renderer can show a side-by-side.
 */
function buildWorkflowDiffWidget(spec, version, workspaceId, opts = {}) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('buildWorkflowDiffWidget: `spec` required (object).');
  }
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    throw new Error('buildWorkflowDiffWidget: `workspaceId` required.');
  }
  // Prefer the SERVER-ASSIGNED id (opts.workflowId) — the validator requires the
  // agent to OMIT spec.id so the server mints one, so spec.id is usually absent here
  // (F2 contradiction fix: widget demanded spec.id, validator forbade it).
  const workflowId = String(spec.id || opts.workflowId || '');
  if (!workflowId) throw new Error('buildWorkflowDiffWidget: spec.id (or opts.workflowId) required.');
  const workflowName = String(spec.name || workflowId);
  const change = opts.change === 'update' ? 'update' : 'create';
  const ref = opts.ref || `workflow_diff.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
  const block = {
    type: 'card.workflow_diff',
    workflow_id: workflowId,
    workflow_name: workflowName,
    change,
    proposed_steps: toStepRows(spec.steps),
    approve_action_id: PROPOSAL_RUN_ACTION,
    reject_action_id: PROPOSAL_REJECT_ACTION,
  };
  // Surface the trigger so the card isn't trigger-blind — a human approving a
  // `* * * * *` cron should SEE it's a schedule (and how often) before clicking.
  const trig = spec.trigger && typeof spec.trigger === 'object' ? spec.trigger : null;
  if (trig && typeof trig.kind === 'string') {
    const t = { kind: trig.kind };
    if (typeof trig.cron === 'string') t.cron = trig.cron;
    if (typeof trig.timezone === 'string') t.timezone = trig.timezone;
    if (typeof trig.source === 'string') t.source = trig.source;
    block.trigger = t;
  }
  if (typeof spec.description === 'string' && spec.description.length > 0) {
    block.description = spec.description;
  }
  if (change === 'update' && Array.isArray(opts.currentSteps)) {
    block.current_steps = toStepRows(opts.currentSteps);
  }
  const wf = encodeURIComponent(workflowId);
  const ver = encodeURIComponent(String(version));
  return {
    schema: WIDGET_SCHEMA,
    // `workflow` + `version` ride on the source AND are baked into the action
    // paths below — Approve promotes exactly the version shown on this card (not
    // a newer pending one the agent may have added since). The ActionTarget
    // contract is method + path only; promote/reject need no request body.
    source: { workflow: workflowId, version, ref },
    blocks: [block],
    actions: {
      [PROPOSAL_RUN_ACTION]:    { method: 'POST', path: `/v1/workspaces/${workspaceId}/workflows/${wf}/versions/${ver}/promote` },
      [PROPOSAL_REJECT_ACTION]: { method: 'POST', path: `/v1/workspaces/${workspaceId}/workflows/${wf}/versions/${ver}/reject` },
    },
  };
}

/**
 * Build a card.workflow_run BlockKitDoc for a newly-dispatched run.
 *
 * `cancel_action_id` is included only when the run hasn't reached a terminal
 * state — the renderer hides the cancel button otherwise. `detail_href`
 * deep-links to the run-detail page in workspace-web; the chat surface wraps
 * it for navigation as it sees fit.
 *
 * @param {object} args
 * @param {string} args.workflowId
 * @param {string} args.workflowName
 * @param {string} args.runId
 * @param {string} args.status        — RunStatusLite literal.
 * @param {string} args.startedAt     — ISO timestamp.
 * @param {string} args.workspaceId
 * @param {string} [args.currentStepId]
 * @param {number} [args.stepsTotal]
 * @param {string} [opts.ref]
 */
function buildWorkflowRunWidget(args, opts = {}) {
  if (!args || typeof args !== 'object') throw new Error('buildWorkflowRunWidget: `args` required.');
  for (const k of ['workflowId', 'workflowName', 'runId', 'status', 'startedAt', 'workspaceId']) {
    if (typeof args[k] !== 'string' || !args[k]) {
      throw new Error(`buildWorkflowRunWidget: \`${k}\` required.`);
    }
  }
  const terminal = ['success', 'failed', 'cancelled', 'timed_out', 'budget_exceeded'].includes(args.status);
  const ref = opts.ref || `workflow_run.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
  const block = {
    type: 'card.workflow_run',
    workflow_id: args.workflowId,
    workflow_name: args.workflowName,
    run_id: args.runId,
    status: args.status,
    started_at: args.startedAt,
    detail_href: `/workspaces/${args.workspaceId}/workflow-runs/${args.runId}`,
  };
  if (typeof args.currentStepId === 'string' && args.currentStepId) block.current_step_id = args.currentStepId;
  if (Number.isFinite(args.stepsTotal)) block.steps_total = args.stepsTotal;
  if (!terminal) block.cancel_action_id = RUN_CANCEL_ACTION;
  const actions = {};
  if (!terminal) {
    actions[RUN_CANCEL_ACTION] = {
      method: 'POST',
      path: `/v1/workspaces/${args.workspaceId}/workflow-runs/${args.runId}/cancel`,
    };
  }
  return {
    schema: WIDGET_SCHEMA,
    source: { workflow: args.workflowId, run: args.runId, ref },
    blocks: [block],
    actions,
  };
}

// ── D-APPROVAL-INLINE — inline approval card widget builder ─────────────────
//
// Emitted by requestApproval so the chat surface renders Approve/Deny buttons
// inline (under the requesting agent's text reply). Click handlers POST
// directly to the runtime-api resolve endpoint per the D64 boundary — the
// connector handles the click, not the agent. Decision is encoded in the
// action_id ("approve.<id>" vs "deny.<id>") because BlockKitDoc.actions
// doesn't carry a request body.
function buildApprovalWidget(approval, opts = {}) {
  if (!approval || typeof approval !== 'object') {
    throw new Error('buildApprovalWidget: `approval` required (object).');
  }
  const id = String(approval.id || '');
  // APPROVAL-FLOW-REDESIGN v0.2 β2c — the canonical shape carries the action label on
  // `typedAction.summary` (e.g. `{kind:'agent.hire', summary:'Hire a CFO'}`); the legacy
  // shape carried it on the top-level `action` string. Accept both so hire/request_agent
  // (which only writes the typed shape) no longer fails widget emission silently and the
  // operator gets the real card.approval with Approve/Deny instead of the agent's fake
  // markdown card. `evidence.summary` is the last-resort tertiary fallback used by free-
  // text request_approval callers that didn't set typedAction.
  const action = String(
    approval.action
    || approval.typedAction?.summary
    || approval.evidence?.summary
    || ''
  );
  if (!id) throw new Error('buildApprovalWidget: approval.id required.');
  if (!action) throw new Error('buildApprovalWidget: approval.action required (or typedAction.summary).');
  const approveActionId = `approve.${id}`;
  const denyActionId = `deny.${id}`;
  // ACTION-APPROVAL-GATE.md P3 — the resolve endpoint base. Defaults to the
  // runtime-api KV approvals path (legacy request_approval / hire). A held
  // CONNECTOR action passes the workspaces-api PG path
  // (`/v1/workspaces/<ws>/approvals`) so Approve/Deny hit the gate's executor.
  const resolveBase = String(opts.resolveBase || '/api/sandbox/approvals').replace(/\/$/, '');
  const resolvePath = `${resolveBase}/${encodeURIComponent(id)}/resolve`;
  return {
    schema: WIDGET_SCHEMA,
    source: { connector: 'approvals', ref: id },
    blocks: [{
      type: 'card.approval',
      approval_id: id,
      action,
      ...(approval.details ? { details: String(approval.details) } : {}),
      ...(opts.requesterLabel ? { requester_label: String(opts.requesterLabel) } : {}),
      // Structured-gate fields (ACTION-APPROVAL-GATE.md P3) — present only for a gated
      // connector hold; legacy/free-text cards omit them and render as before. Accept BOTH
      // legacy snake_case AND canonical β2c camelCase shapes (request_agent writes the
      // typed shape: `riskCategory`/`gateLevel`/`expiresAt` + nested `evidence.summary`).
      ...(approval.risk_category || approval.riskCategory
        ? { risk_category: String(approval.risk_category || approval.riskCategory) }
        : {}),
      ...(approval.gate_level || approval.gateLevel
        ? { gate_level: String(approval.gate_level || approval.gateLevel) }
        : {}),
      ...(approval.evidence_summary || approval.evidence?.summary
        ? { evidence_summary: String(approval.evidence_summary || approval.evidence.summary) }
        : {}),
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — WHOSE account a held
      // connector action touches, so the inline card shows it to the operator at decision time
      // (parity with the ApprovalDock). Present only for connector holds; other cards omit them.
      ...(approval.acting_scope ? { acting_scope: String(approval.acting_scope) } : {}),
      ...(approval.acting_account_email ? { acting_account_email: String(approval.acting_account_email) } : {}),
      ...(approval.expires_at || approval.expiresAt
        ? { expires_at: String(approval.expires_at || approval.expiresAt) }
        : {}),
      approve_action_id: approveActionId,
      deny_action_id: denyActionId,
    }],
    // Same path for both buttons; the runtime-api endpoint reads the action_id
    // out of the request envelope and flips the decision accordingly. Keeping
    // it one path means the existing /resolve endpoint doesn't need a query
    // string variant (it already accepts {decision} in the body — the FE
    // dispatcher derives that from action_id and sends it).
    actions: {
      [approveActionId]: { method: 'POST', path: resolvePath },
      [denyActionId]:    { method: 'POST', path: resolvePath },
    },
  };
}

// ── Phase 15 — ask_user elicit widget (AGENT-TOOL-PLANE.md §13) ─────────────
//
// Builds a `card.elicit` BlockKitDoc that the chat surface renders as an adaptive input
// control. Click handlers POST to runtime-api's `/v1/asks/:askId/answer` per the D-ASK-3
// first-click-wins protocol; per D64 the agent never observes the click — the answer rides
// back via a `user_answer` inbox envelope.
//
// `submit_action_id` / `skip_action_id` are stable strings derived from askId so the
// widgetActionRouter can route both buttons to the same endpoint.
function buildElicitWidget(ask) {
  if (!ask || typeof ask !== 'object') {
    throw new Error('buildElicitWidget: ask object required');
  }
  const askId = String(ask.askId || '');
  if (!askId) throw new Error('buildElicitWidget: ask.askId required');
  const question = String(ask.question || '');
  if (!question) throw new Error('buildElicitWidget: ask.question required');
  const inputType = String(ask.inputType || '');
  const VALID = new Set(['text', 'select', 'multiselect', 'checkbox', 'exclusive', 'composite', 'wizard']);
  if (!VALID.has(inputType)) {
    throw new Error(`buildElicitWidget: inputType must be one of ${[...VALID].join(', ')}`);
  }
  const submitActionId = `ask_submit.${askId}`;
  const skipActionId = `ask_skip.${askId}`;
  // Both buttons POST to /v1/asks/:askId/answer — the body shape ({value} vs {declined}) is
  // composed client-side by widgetActionRouter so the renderer doesn't need separate paths.
  const answerPath = `/api/sandbox/asks/${encodeURIComponent(askId)}/answer`;
  const block = {
    type: 'card.elicit',
    ask_id: askId,
    question,
    input_type: inputType,
    submit_action_id: submitActionId,
    skip_action_id: skipActionId,
  };
  if (Array.isArray(ask.options) && ask.options.length) {
    block.options = ask.options.map((o) => ({
      value: String(o.value),
      label: String(o.label || o.value),
      ...(o.description ? { description: String(o.description) } : {}),
    }));
  }
  if (ask.defaultValue !== undefined && ask.defaultValue !== null) {
    block.default_value = Array.isArray(ask.defaultValue)
      ? ask.defaultValue.map(String)
      : String(ask.defaultValue);
  }
  if (ask.schema && typeof ask.schema === 'object') {
    block.schema = ask.schema;
  }
  // D-ASK-10 — wizard steps. Pass through the agent's step list verbatim, mapping any agent-
  // camelCase variants to the wire snake_case (input_type / default_value) the renderer expects.
  if (Array.isArray(ask.steps) && ask.steps.length) {
    block.steps = ask.steps.map((s) => {
      const out = {
        id: String(s.id),
        title: String(s.title),
        input_type: String(s.input_type || s.inputType),
      };
      if (s.question) out.question = String(s.question);
      if (Array.isArray(s.options) && s.options.length) {
        out.options = s.options.map((o) => ({
          value: String(o.value),
          label: String(o.label || o.value),
          ...(o.description ? { description: String(o.description) } : {}),
        }));
      }
      const dv = s.default_value !== undefined ? s.default_value : s.defaultValue;
      if (dv !== undefined && dv !== null) {
        out.default_value = Array.isArray(dv) ? dv.map(String) : String(dv);
      }
      if (s.placeholder) out.placeholder = String(s.placeholder);
      return out;
    });
  }
  return {
    schema: WIDGET_SCHEMA,
    source: { app: 'ask_user', ref: askId },
    // ASK-STATEFUL (2026-06-14) — the elicit card is a LIVING widget keyed by askId. On
    // /asks/:id/answer, runtime-api writes a v2 AGENT_WIDGETS doc with the block's answered_status +
    // answer_value set, and the FE's useChannelWidgetLiveness hydrate/overlay restores it across
    // channel switches + reloads (the answered state no longer lives only in local React state, so a
    // remount no longer re-prompts "Awaiting your input"). `id`/`live` are the FE's overlay key +
    // contract hint — same mechanism the living connect card uses.
    id: askId,
    live: true,
    blocks: [block],
    actions: {
      [submitActionId]: { method: 'POST', path: answerPath },
      [skipActionId]:   { method: 'POST', path: answerPath },
    },
  };
}

// ── Phase 14c — mode-1 widget builder (AGENT-TOOL-PLANE.md §12) ─────────────
//
// Mirrors packages/widgets/src/catalog.ts's generic pass-through pattern, but
// dep-free so it can live inside the sandboxed mcp-agent-server. The frontend
// renderer (`@nomik/widgets` BlockKitDocSchema) strips extras when parsing —
// so the structuredContent's LLM-facing fields (count/shown/tasks/etc.) ride
// through silently and only the card-shape fields land in the rendered block.
//
// Inputs:
//   - widgetHint: { kind: 'card.<X>' [, ref: '<stable id>'] } — what to render
//   - payload: the FULL structuredContent that carried widgetHint (the worker
//              forwards it verbatim; this helper strips by virtue of how the
//              receiving Zod schema parses on the frontend).
//
// Returns a BlockKitDoc matching `@nomik/widgets` v1. Throws when widgetHint
// is missing/malformed — caller (the send_message mediator) catches + falls
// through to plain text reply.
function buildModeOneWidget(widgetHint, payload) {
  if (!widgetHint || typeof widgetHint !== 'object') {
    throw new Error('buildModeOneWidget: widgetHint required (object)');
  }
  const kind = String(widgetHint.kind || '');
  if (!kind.startsWith('card.')) {
    throw new Error(`buildModeOneWidget: kind "${kind}" must start with "card."`);
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('buildModeOneWidget: payload required (object)');
  }
  // Strip widgetHint from the payload before spreading so it doesn't appear on
  // the block. Everything else rides through; Zod on the frontend drops extras.
  const { widgetHint: _hint, ...rest } = payload;
  const ref = widgetHint.ref ? String(widgetHint.ref) : undefined;
  // `card.connect` / `card.approval` / preview / workflow_diff / workflow_run
  // are all MODE_2_ONLY per the catalog. The mediator should never call this
  // builder for those — guard at the boundary so a programming error surfaces
  // instead of producing a broken doc.
  const MODE_2_ONLY = new Set([
    'card.approval', 'card.connect', 'card.preview',
    'card.workflow_diff', 'card.workflow_run', 'card.workflow_template_install',
  ]);
  if (MODE_2_ONLY.has(kind)) {
    throw new Error(`buildModeOneWidget: kind "${kind}" is mode-2-only (server-side direct emit); refusing to build via mode-1`);
  }
  return {
    schema: WIDGET_SCHEMA,
    source: {
      app: `tool-${kind.replace(/^card\./, '')}`,
      ...(ref ? { ref } : {}),
    },
    blocks: [{ type: kind, ...rest }],
  };
}

// ── W-4 — custom agent-authored "living" widgets ────────────────────────────
//
// `widget_post` lets an agent emit its OWN addressable widget (a live KPI tile, a
// doc, a dashboard) built from the engine's block-views — not one of the fixed
// cards. It carries the W-1 `id` so a later `widget_update` re-projects the SAME
// widget in place. These are PURE builders; the server handler does the KV store +
// deliverToInbox (and, behind the approvals lane's D-AP-17, the `widget.updated`
// push that makes the update live). Validation here is structural only — the
// frontend BlockKitRenderer is the permissive schema authority.

function buildAgentWidget({ id, display, blocks, source }) {
  if (!id || typeof id !== 'string') throw new Error('buildAgentWidget: id required (string)');
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('buildAgentWidget: blocks required (non-empty array)');
  }
  for (const b of blocks) {
    if (!b || typeof b !== 'object' || typeof b.type !== 'string') {
      throw new Error('buildAgentWidget: each block must be an object with a string `type`');
    }
  }
  const doc = {
    schema: WIDGET_SCHEMA,
    source: source || { app: 'agent-widget', ref: id },
    blocks,
    id,
  };
  // `inline` is the default render target — omit it for byte-parity with v1 docs.
  if (display && display !== 'inline') doc.display = display;
  return doc;
}

function validateBlocks(blocks, ctx) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error(`${ctx}: blocks required (non-empty array)`);
  }
  for (const b of blocks) {
    if (!b || typeof b !== 'object' || typeof b.type !== 'string') {
      throw new Error(`${ctx}: each block must be an object with a string \`type\``);
    }
  }
}

// Re-project an existing widget doc's blocks, preserving id/display/source. Pure
// (never mutates the input). Two update shapes:
//
//   - FULL replace — pass an array (back-compat) or `{ blocks: [...] }`. The agent
//     re-emits the whole block set; cheapest to reason about, but costs the LLM the
//     full document every tick.
//   - DELTA — pass `{ patch: [{ index, block }], append: [block, …] }`. `patch`
//     replaces specific blocks by 0-based index against the CURRENT stored doc;
//     `append` pushes new blocks onto the end. This is the streaming path: an agent
//     flips one status line, bumps one metric, or streams rows into a table/log
//     WITHOUT re-emitting everything it already posted. The caller persists the
//     merged full doc to AGENT_WIDGETS (the wire + FE stay full-doc — delta is an
//     authoring-cost optimization, the rehydrate/overlay paths are unchanged).
function applyWidgetUpdate(doc, update) {
  if (!doc || typeof doc !== 'object') throw new Error('applyWidgetUpdate: doc required (object)');
  // An array second arg is the original wholesale-replace signature.
  const spec = Array.isArray(update) ? { blocks: update } : (update && typeof update === 'object' ? update : {});
  const { blocks, patch, append } = spec;

  if (blocks !== undefined) {
    validateBlocks(blocks, 'applyWidgetUpdate.blocks');
    return { ...doc, blocks };
  }

  const hasPatch = Array.isArray(patch) && patch.length > 0;
  const hasAppend = Array.isArray(append) && append.length > 0;
  if (!hasPatch && !hasAppend) {
    throw new Error('applyWidgetUpdate: provide `blocks` (full replace) or `patch`/`append` (delta)');
  }
  const next = Array.isArray(doc.blocks) ? doc.blocks.slice() : [];
  if (hasPatch) {
    for (const p of patch) {
      if (!p || typeof p !== 'object' || !Number.isInteger(p.index)) {
        throw new Error('applyWidgetUpdate: each patch entry needs an integer `index`');
      }
      if (p.index < 0 || p.index >= next.length) {
        throw new Error(`applyWidgetUpdate: patch index ${p.index} out of range (current widget has ${next.length} block(s))`);
      }
      validateBlocks([p.block], 'applyWidgetUpdate.patch.block');
      next[p.index] = p.block;
    }
  }
  if (hasAppend) {
    validateBlocks(append, 'applyWidgetUpdate.append');
    next.push(...append);
  }
  if (next.length === 0) throw new Error('applyWidgetUpdate: the update would leave the widget with no blocks');
  return { ...doc, blocks: next };
}

module.exports = {
  WIDGET_SCHEMA,
  DISMISS_PATH,
  buildStartConnectPath,
  buildSuggestConnectorWidget,
  buildWorkflowDiffWidget,
  buildWorkflowRunWidget,
  buildApprovalWidget,
  buildModeOneWidget,
  buildElicitWidget,
  buildAgentWidget,
  applyWidgetUpdate,
};
