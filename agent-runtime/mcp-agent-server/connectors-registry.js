'use strict';

/**
 * MCP connectors-registry — hot-load per-workspace connector actions at
 * session start, refresh via NATS on connector.activated / revoked events.
 *
 * v1 contract (WS-CONNECTORS-MARKETPLACE §5.2):
 *   - At AgentMCPServer boot, call `prefetchActiveConnections(deps)` to pull
 *     the active bindings for PRINCIPAL.workspaceId from workspaces-api.
 *   - For every active binding whose connector has an `actions[]` declaration,
 *     register an MCP tool named `<kind>.<action>` that dispatches via
 *     `POST /v1/connections/:bindingId/actions/:actionName` (the connector
 *     handles the side-effect server-side; the MCP just relays).
 *   - Subscribe to NATS subjects (singular, aligned to
 *     workspaces-api ConnectorActivationPublisher):
 *       t.<workspaceId>.connector.activated
 *       t.<workspaceId>.connector.revoked  (NOTE: revoked-side has no
 *         publisher yet in workspaces-api; activated-side is live.)
 *     and re-run the prefetch on every event (idempotent register-or-replace).
 *
 * In v1 the per-connector `actions[]` declarations don't exist yet — that's
 * P7. This module ships the **scaffold**: it can fetch + log + emit a
 * "no actions yet" notice. When P7 lands, the action-registration loop fills
 * in automatically without re-architecting this module.
 *
 * Pure exports — no NATS or HTTP at module load time. Callers pass deps so
 * the module is unit-testable without booting the full server.
 */

/**
 * Fetch active connections for the principal's workspace from workspaces-api.
 *
 * @param {object} deps
 * @param {string} deps.workspacesApiUrl  - WORKSPACES_API_URL env value.
 * @param {string} deps.agentApiToken     - AGENT_API_TOKEN env value (JWT).
 * @param {string} deps.workspaceId       - PRINCIPAL.workspaceId.
 * @param {Function} [deps.fetchImpl]     - optional fetch override (for tests).
 * @returns {Promise<Array<{id: string, kind: string, authMode: string, status: string, credentialsVaultRef: string|null}>>}
 *   The active bindings. Empty array on 4xx/5xx (logged but non-fatal — agent
 *   session boots without integrations rather than refusing to start).
 */
async function fetchActiveConnections(deps) {
  const { workspacesApiUrl, agentApiToken, workspaceId, fetchImpl } = deps;
  if (!workspacesApiUrl) throw new Error('fetchActiveConnections: workspacesApiUrl required');
  if (!agentApiToken) throw new Error('fetchActiveConnections: agentApiToken required');
  if (!workspaceId) throw new Error('fetchActiveConnections: workspaceId required');
  const fetcher = fetchImpl || globalThis.fetch.bind(globalThis);

  const url = `${workspacesApiUrl}/v1/workspaces/${workspaceId}/connectors?status=active`;
  let res;
  try {
    res = await fetcher(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${agentApiToken}`,
        'Content-Type': 'application/json',
      },
    });
  } catch (err) {
    // Network failure — agent boots without integrations. Future hot-reload
    // on `connection.activated` NATS event recovers state on next event.
    return { ok: false, status: 0, bindings: [], error: err.message };
  }

  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, bindings: [], error: await safeReadText(res) };
  }

  let body;
  try { body = await res.json(); } catch (err) {
    return { ok: false, status: res.status, bindings: [], error: 'invalid_json' };
  }
  const bindings = (body && body.data && Array.isArray(body.data.bindings)) ? body.data.bindings : [];
  return { ok: true, status: res.status, bindings };
}

async function safeReadText(res) {
  try { return await res.text(); } catch { return ''; }
}

/**
 * Register MCP tools for every active connection per CONNECTOR-PLANE-V2 §4.
 *
 * Registration shape (per active binding):
 *   - ONE umbrella tool `<kind>_action` (always). Input: { action, ...action-specific args }.
 *     Dispatches to the right action handler by `action` discriminator. Keeps the eager tool
 *     surface bounded at O(bound_connectors), independent of actions-per-connector.
 *   - PER-eager-action tool `<kind>_<action>` (only for actions in connector.eagerActions[]).
 *     Same dispatch path but with the action's input-schema inline so the model doesn't pay
 *     the connector_actions discovery hop for hot-path actions.
 *
 * V1 registered every action as its own top-level tool. At 10 bound × 5 actions that was 50
 * dynamic tools per turn (~6 KB tools/list). V2 caps at 10 umbrellas + ~3 eager sub-actions =
 * ~13 tools / ~1.8 KB. Saves linearly per bound connector.
 *
 * @param {object} server  - The AgentMCPServer instance (or a stub with
 *                            `addToolDef({name, description, inputSchema})`
 *                            + `addToolHandler(name, async (args) => ...)`).
 * @param {Array<object>} bindings  - As returned by fetchActiveConnections.
 * @param {object} connectorRegistry  - Map from kind → { actions: [{name, description, inputSchema}], eagerActions: [...] }.
 *                                       Empty/undefined `actions` is a no-op.
 * @param {object} deps  - { workspacesApiUrl, agentApiToken, fetchImpl? } — used by the dispatcher.
 * @returns {{ registered: string[]; skipped: Array<{kind: string, reason: string}> }}
 */
// TOOL-ECONOMICS Phase 2 (D-TE-2) — map a connector action's `sideEffect` declaration
// to the 4 MCP Phase 5 annotation booleans. Defaults to 'write' (conservative — the
// deriveToolClass fallback never under-counts writes). The fixed enum forces every
// new connector action to make an explicit declaration; `test:tool-economics-class-completeness`
// (scripts/audit/connector-side-effect-coverage.mjs) gates it at CI.
function annotationsForSideEffect(sideEffect) {
  switch (sideEffect) {
    case 'read':
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    case 'decide':
      return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
    case 'write':
    default:
      // No declaration → conservative 'write' (matches deriveToolClass fallback).
      return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  }
}

function registerConnectorTools(server, bindings, connectorRegistry, deps) {
  const registered = [];
  const skipped = [];
  // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-1 — register ONE tool per
  // DISTINCT kind, not per binding. A workspace gmail + a member's personal gmail
  // are both kind=google_workspace; per-binding registration made the second
  // overwrite the first in the name-keyed tool Map (register-or-replace) and baked
  // a single binding.id into the dispatch URL. WHICH binding to use is chosen by the
  // acting principal — known only at call time — so dispatch is now BY KIND, resolved
  // server-side (ConnectionResolver) against the trusted X-Waker-Assertion header.
  const seenKinds = new Set();
  for (const binding of bindings || []) {
    if (!binding || typeof binding.kind !== 'string' || !binding.kind) continue;
    const kind = binding.kind;
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    const connector = connectorRegistry[kind];
    if (!connector) {
      skipped.push({ kind, reason: 'unknown-connector' });
      continue;
    }
    const actions = Array.isArray(connector.actions) ? connector.actions : [];
    if (actions.length === 0) {
      skipped.push({ kind, reason: 'no-actions-declared' });
      continue;
    }
    const validActions = actions.filter((a) => a && typeof a.name === 'string' && a.name);
    const actionNames = validActions.map((a) => a.name);
    if (validActions.length === 0) {
      skipped.push({ kind, reason: 'all-actions-missing-name' });
      continue;
    }

    // Umbrella tool — `<kind>_action`. ONE per DISTINCT kind regardless of action count.
    const umbrellaName = `${kind}_action`;
    const displayName = connector.displayName || kind;
    const umbrellaDesc =
      `${displayName} — call any action via { action, …action-specific args }. ` +
      `Available actions: ${actionNames.join(', ')}. ` +
      `For per-action input schemas, call connector_actions({kind:"${kind}"}).`;
    const umbrellaSchema = {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: actionNames,
          description: `Which action to invoke on ${kind}. Use connector_actions({kind}) for the per-action input schema.`,
        },
        // Per-action params nested so the umbrella schema doesn't list every union member's
        // properties at the top level (would explode the description and re-create v1's bloat).
        // The model passes the action-specific shape under `params`.
        params: {
          type: 'object',
          description: "The action's input arguments (shape comes from connector_actions). Pass an empty object if the action takes no parameters.",
        },
        // ACTION-APPROVAL-GATE.md P3 — runtime auto-injects channelId for approval routing.
        channelId: {
          type: 'string',
          description: '(internal — leave unset; the runtime fills the current channel for approval routing).',
        },
        // CONNECTOR-PRINCIPAL-BINDING §7.3 — runtime auto-injects the run-scoped, server-signed
        // X-Waker-Assertion so workspaces-api can use the caller's PERSONAL binding. The model
        // CANNOT set this (asTools overwrites it from trusted run context); listing it here is only
        // so asTools' schema-driven injector recognizes the field.
        wakerAssertion: {
          type: 'string',
          description: '(internal — leave unset; the runtime fills the trusted acting-principal assertion).',
        },
        // next-UX P2 (goal spine) — runtime auto-injects the turn's goal so a HELD action's
        // approval record attributes to it (action_approval.goal_id). Same posture as
        // wakerAssertion: asTools always overwrites; never model-settable.
        goalId: {
          type: 'string',
          description: "(internal — leave unset; the runtime fills the current goal for attribution).",
        },
      },
      required: ['action'],
    };
    const umbrellaHandler = buildUmbrellaDispatcher(kind, validActions, deps, server);
    // TOOL-ECONOMICS Phase 2 — umbrella tool is by definition a routing decision
    // (the agent chooses which action to invoke), so it carries `decide`/openWorld
    // semantics regardless of any one sub-action's sideEffect.
    const umbrellaAnnotations = annotationsForSideEffect('decide');
    server.addToolDef({ name: umbrellaName, description: umbrellaDesc, inputSchema: umbrellaSchema, annotations: umbrellaAnnotations });
    server.addToolHandler(umbrellaName, umbrellaHandler);
    registered.push(umbrellaName);

    // Per-eager-action tools — only the operator-curated allowlist gets a top-level tool.
    // CI gate `test:eager-actions-policy` (workspaces-api side) caps eagerActions.length ≤ 2.
    const eagerActions = Array.isArray(connector.eagerActions) ? connector.eagerActions : [];
    for (const eagerName of eagerActions) {
      const action = validActions.find((a) => a.name === eagerName);
      if (!action) {
        skipped.push({ kind, reason: `eager-action-not-found:${eagerName}` });
        continue;
      }
      const toolName = `${kind}_${action.name}`;
      const description = String(action.description || `${kind} ${action.name}`);
      const baseSchema = action.inputSchema || { type: 'object', properties: {} };
      const inputSchema = {
        ...baseSchema,
        properties: {
          ...(baseSchema.properties || {}),
          channelId: {
            type: 'string',
            description: '(internal — leave unset; the runtime fills the current channel for approval routing).',
          },
          // CONNECTOR-PRINCIPAL-BINDING §7.3 — see umbrella schema. Runtime-injected, not model-settable.
          wakerAssertion: {
            type: 'string',
            description: '(internal — leave unset; the runtime fills the trusted acting-principal assertion).',
          },
          // next-UX P2 (goal spine) — see umbrella schema. Runtime-injected, not model-settable.
          goalId: {
            type: 'string',
            description: "(internal — leave unset; the runtime fills the current goal for attribution).",
          },
        },
      };
      const handler = buildActionDispatcher(kind, action, deps, server);
      // TOOL-ECONOMICS Phase 2 — map action.sideEffect → MCP annotation booleans.
      // Missing/unknown → conservative 'write' default per D-TE-2.
      const annotations = annotationsForSideEffect(action.sideEffect);
      server.addToolDef({ name: toolName, description, inputSchema, annotations });
      server.addToolHandler(toolName, handler);
      registered.push(toolName);
    }
  }
  return { registered, skipped };
}

/** Mirror of workspaces-api's classifyVerbFromMethod (sdkPassthrough.ts).
 *  Kept here so the agent-side approval card can label the verb without an
 *  extra round-trip. Two sources of truth is acceptable — both consume the
 *  SAME SDK method-path verb convention; drift would surface in tests. */
function guessVerbFromMethod(method) {
  if (!method || typeof method !== 'string') return null;
  // Read verbs — agent-side never sees these (read gate-bypasses upstream),
  // but defense in depth.
  if (/\.(list|listall|get|getall|getmany|batchget|retrieve|search|query|find|findone|findmany|fetch|read|download|export|count|exists|head|aggregate|history|info|describe|me|whoami|self|introspect|peek|instances|freebusy|version|about)$/i.test(method)) return 'read';
  if (/^(search|find|read|list|get|describe|introspect)\b/i.test(method)) return 'read';
  if (/\.search\./i.test(method)) return 'read';
  // Send-class.
  if (/\.(send|post|publish|notify|broadcast|dispatch|email|message|tweet|sms)$/i.test(method)) return 'send';
  // Admin-class.
  if (/\.(setiampolicy|setacl|grant|revoke|invite|kick|ban|archive|unarchive|setadmin)$/i.test(method)) return 'admin';
  if (/^(acl|permissions|admin|orgs|members|teams|policies|webhooks)\./i.test(method)) return 'admin';
  return 'write';
}

/**
 * Umbrella dispatcher — routes `<kind>_action({action, params, channelId})` to the right
 * action handler. Validates `action` against the connector's actions list; flattens `params`
 * back into the workspaces-api action route's `input` shape so the wire contract stays
 * unchanged from the per-action dispatchers.
 */
function buildUmbrellaDispatcher(kind, validActions, deps, server) {
  const byName = new Map(validActions.map((a) => [a.name, a]));
  return async function dispatchUmbrella(args) {
    const action = args && typeof args.action === 'string' ? args.action : '';
    const matched = byName.get(action);
    if (!matched) {
      const known = validActions.map((a) => a.name).join(', ');
      return {
        isError: true,
        content: [{ type: 'text', text: `[unknown_action] ${kind}_action: "${action}" is not a known action on ${kind}. Known: ${known}. Call connector_actions({kind:"${kind}"}) for the input schemas.` }],
      };
    }
    const rawParams = args && typeof args.params === 'object' && args.params !== null ? args.params : {};
    const channelId = args && typeof args.channelId === 'string' ? args.channelId : undefined;
    // CONNECTOR-PRINCIPAL-BINDING §7.3 — the runtime-injected waker assertion rides TOP-LEVEL (set by
    // asTools), never folded into the action input.
    const wakerAssertion = args && typeof args.wakerAssertion === 'string' ? args.wakerAssertion : undefined;
    // next-UX P2 (goal spine) — runtime-injected goal, top-level like the assertion.
    const goalId = args && typeof args.goalId === 'string' ? args.goalId : undefined;
    // Defense-in-depth: `params` is model-controlled, so STRIP any reserved runtime field the model
    // tried to nest there — only the asTools-injected top-level channelId/wakerAssertion/goalId may
    // survive. Without this, a prompt-injected `params.wakerAssertion` would reach the
    // X-Waker-Assertion header and lean entirely on the server signature check; the invariant is
    // "never model-settable", here too.
    const { channelId: _nestedCid, wakerAssertion: _nestedWa, goalId: _nestedGid, ...params } = rawParams;
    // Delegate to the per-action dispatcher (same wire contract: action input under `input`,
    // approval-routing channelId + waker assertion + goal top-level).
    const subDispatch = buildActionDispatcher(kind, matched, deps, server);
    const passthrough = { ...params };
    if (channelId) passthrough.channelId = channelId;
    if (wakerAssertion) passthrough.wakerAssertion = wakerAssertion;
    if (goalId) passthrough.goalId = goalId;
    return subDispatch(passthrough);
  };
}

/**
 * Build the handler that dispatches an MCP tool call to workspaces-api's
 * connector-action route. Per D64 the connector handles the side-effect
 * server-side; the MCP server just relays the input + returns the result.
 */
function buildActionDispatcher(kind, action, deps, server) {
  return async function dispatch(args) {
    const { workspacesApiUrl, agentApiToken, workspaceId, fetchImpl } = deps;
    const fetcher = fetchImpl || globalThis.fetch.bind(globalThis);
    // ACTION-APPROVAL-GATE.md P3 — the worker auto-injects channelId (the
    // current channel) into args. Strip it from the action INPUT (the connector
    // handler must not see it) and forward it top-level so workspaces-api can
    // route the approval card + the wake-on-decision back to this channel.
    // CONNECTOR-PRINCIPAL-BINDING §7.3 — likewise strip the runtime-injected
    // `wakerAssertion` from the action INPUT and carry it as the X-Waker-Assertion
    // HEADER (not the body). workspaces-api's resolveActingPrincipal verifies the
    // runtime-api signature + workspace/agent binding to decide which PERSONAL
    // connector binding (if any) this turn may use. Absent ⇒ workspace-only.
    // next-UX P2 — `goalId` likewise strips from the INPUT and rides the BODY top-level so a held
    // action's approval record attributes to the turn's goal (advisory; asTools-injected only).
    const { channelId, wakerAssertion, goalId, ...input } = (args && typeof args === 'object') ? args : {};
    // Route is workspace-scoped so workspaceContext middleware binds RLS.
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-1 — dispatch BY KIND, not by
    // a baked binding.id: workspaces-api resolves kind → the right binding for the
    // acting principal (ConnectionResolver) from the X-Waker-Assertion header, so a
    // workspace + personal binding of the same kind no longer collide on one tool.
    const url = `${workspacesApiUrl}/v1/workspaces/${workspaceId}/connectors/${kind}/actions/${action.name}`;
    const headers = {
      Authorization: `Bearer ${agentApiToken}`,
      'Content-Type': 'application/json',
    };
    if (typeof wakerAssertion === 'string' && wakerAssertion) headers['X-Waker-Assertion'] = wakerAssertion;
    const res = await fetcher(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input,
        ...(channelId ? { channelId } : {}),
        ...(typeof goalId === 'string' && goalId ? { goalId } : {}),
      }),
    });
    let body;
    try { body = await res.json(); } catch { body = null; }
    if (res.status < 200 || res.status >= 300) {
      // Surface platform errors AS errors — set isError so the engine's
      // tool-result loop sees a failure block (not success-with-failure-text)
      // and tag the content with the machine-readable code from the RFC 9457
      // problem-details envelope so Oracle's prompt can recognize the failure
      // class instead of confabulating one. See docs/specs/IDENTITY-UNIFICATION.md §1.6.
      const err = (body && (body.detail || body.message)) || `HTTP ${res.status}`;
      const code = (body && typeof body.code === 'string' && body.code)
        || `http_${res.status}`;
      return {
        isError: true,
        content: [{ type: 'text', text: `[${code}] ${kind}.${action.name} failed: ${err}` }],
      };
    }
    // ACTION-APPROVAL-GATE.md — the action was HELD for human approval (202).
    // The platform executes it server-side once a human approves (D-AG-5); the
    // agent must NOT retry or perform it another way. Return a clear, non-error
    // pending result so the engine's loop stops chasing this tool — the agent
    // leaves the loop, which is what kills the duplicate-card / "didn't see I
    // approved" / forgot-to-re-ask failure classes.
    //
    // The controller returns ApiResponse.success(...), so the held payload is
    // UNDER `body.data` (`{ success, data:{status, approvalId, …}, metadata }`),
    // not at the top level — read the unwrapped payload exactly like the success
    // path below does.
    const payload = body && body.data !== undefined ? body.data : body;
    if (res.status === 202 && payload && payload.status === 'pending_approval') {
      const risk = payload.riskCategory ? ` (${payload.riskCategory})` : '';
      // Derive a human-friendly verb label from the dispatched method so the
      // operator sees "Allow Nomik to send via google_workspace" instead of
      // the opaque "google_workspace.gmail_api". The verb mirrors the
      // workspaces-api classifyVerb output (send/write/admin) — kept in sync
      // by responsibility (both classifiers consume SDK method paths).
      const method = (args && typeof args === 'object' && typeof args.method === 'string') ? args.method : '';
      const verb = guessVerbFromMethod(method);
      const evidence =
        verb
          ? `Allow ${verb.toUpperCase()} on ${kind}. Approving creates a standing grant — future ${verb} calls run without re-approval, until you revoke in Settings → Granted permissions.`
          : (payload.message ? String(payload.message) : `Allow ${kind}.${action.name}. Approving creates a standing grant covering this verb until revoked.`);
      // Emit the inline approval card into the channel the agent is acting in
      // (operator-preferred inline HITL, not a toast). Approve/Deny POST to the
      // workspaces-api gate executor, which runs the held action server-side on
      // approve. Best-effort — a card-emit failure must not change the agent's
      // result (the action is still safely held + visible via GET /approvals).
      if (server && channelId && payload.approvalId) {
        try {
          await server.emitApprovalWidget(
            {
              id: payload.approvalId,
              action: `${kind}.${action.name}${verb ? ` (${verb})` : ''}`,
              risk_category: payload.riskCategory,
              gate_level: 'approval',
              evidence_summary: evidence,
              // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — WHOSE account this
              // touches, so the inline card shows it to the operator at decision time (parity with
              // the ApprovalDock). Personal ⇒ name the provider account; workspace ⇒ say shared.
              ...(payload.actingScope ? { acting_scope: payload.actingScope } : {}),
              ...(payload.actingAccountEmail ? { acting_account_email: payload.actingAccountEmail } : {}),
            },
            channelId,
            { resolveBase: `/v1/workspaces/${workspaceId}/approvals` },
          );
        } catch (err) {
          console.error(`[connector-gate] emit approval card FAILED approvalId=${payload.approvalId}:`, err);
        }
      }
      return {
        content: [
          {
            type: 'text',
            text:
              `⏸️ Held for approval${risk}. Approval id: ${payload.approvalId}. ` +
              `A human must approve this ${kind}.${action.name}${verb ? ` (${verb})` : ''} action. ` +
              `Approving creates a STANDING GRANT — future ${verb || kind} calls of the same verb run automatically until the operator revokes it. ` +
              `The platform will run THIS call server-side on approve and notify you. Do NOT retry or perform it another way.`,
          },
        ],
      };
    }
    // Auto-idempotency, in-flight branch — a prior dispatch of the SAME action
    // input is currently moving through approved → carrying-out → executed.
    // The platform refuses to queue a duplicate; the agent sees a clear
    // "already in flight" message naming the existing approval id. END THE
    // LOOP — the typed envelope will wake the agent with the result when
    // execution finishes. Do NOT retry: there is exactly one execution.
    if (res.status === 202 && payload && payload.status === 'approval_in_flight') {
      return {
        content: [
          {
            type: 'text',
            text:
              `⚡ Already in flight (idempotent). Approval id: ${payload.approvalId}. ` +
              `A prior request with the same input is currently executing — the platform will ` +
              `notify you with the result via the typed envelope. Do NOT dispatch again; ` +
              `wait for the wake. Use approval_get(${payload.approvalId}) only if you need ` +
              `the current state for narration.`,
          },
        ],
      };
    }
    // Auto-idempotency, executed branch — a prior approval for this exact
    // input shape already ran successfully. The body carries the cached
    // result + `idempotent: true` so the agent can recognize "we already
    // did this — here's the data" instead of expecting a fresh execution.
    const ok = body && body.data !== undefined ? body.data : body;
    if (ok && ok.idempotent === true) {
      const dataPreview = JSON.stringify(ok.data, null, 2);
      return {
        content: [
          {
            type: 'text',
            text:
              `✓ Idempotent hit (approval ${ok.approvalId}, executed previously). ` +
              `Cached result below — do NOT dispatch again, use this data directly.\n\n${dataPreview}`,
          },
        ],
      };
    }
    // DOCUMENT DELIVERY (operator 2026-06-04: "download ok but not read" — the connector
    // DELIVERS the file; the AGENT reads it). When an action returns a document payload
    // (documentId + url + filename), fetch the raw bytes HERE and write them to the sandbox
    // filesystem, then hand the agent a PATH to the real file. The agent reads it with its
    // own tools (pdftotext / cat / a CSV/JSON parse / OCR) — the server never reads the
    // content. This also dissolves the "huge file" problem: the agent gets the WHOLE file on
    // disk and aggregates over it (awk/jq), instead of a truncated text blob it would fabricate
    // a total from. (Findings: T-oracle-reads-a-downloaded-receipt, -totals-a-truncated-huge-file.)
    const lvl1 = body && body.data !== undefined ? body.data : body;
    // The mock action returns { data: payload } and ApiResponse wraps it again, so the
    // document payload sits at lvl1.data, not lvl1 (the earlier bug: condition checked the
    // wrong nesting level → always fell through to the raw passthrough → materialize never
    // fired). Pick whichever level carries `documentId`.
    const data = (lvl1 && typeof lvl1 === 'object' && typeof lvl1.documentId !== 'string'
                  && lvl1.data && typeof lvl1.data === 'object' && typeof lvl1.data.documentId === 'string')
      ? lvl1.data : lvl1;
    if (data && typeof data === 'object'
        && typeof data.documentId === 'string'
        && typeof data.url === 'string'
        && typeof data.filename === 'string') {
      const fileUrl = data.url.startsWith('http') ? data.url : `${workspacesApiUrl}${data.url}`;
      const safe = String(data.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const big = Number(data.sizeBytes) > 1000000;
      let status = null;
      let errMsg = null;
      try {
        const fs = require('fs');
        const fres = await fetcher(fileUrl, { headers: { Authorization: `Bearer ${agentApiToken}` } });
        status = fres && fres.status;
        if (fres && fres.status >= 200 && fres.status < 300) {
          const buf = Buffer.from(await fres.arrayBuffer());
          const dir = '/tmp/connector-downloads';
          fs.mkdirSync(dir, { recursive: true });
          const path = `${dir}/${data.documentId}-${safe}`;
          fs.writeFileSync(path, buf);
          const out = { documentId: data.documentId, filename: data.filename, mimeType: data.mimeType, sizeBytes: data.sizeBytes, path };
          const howto = big
            ? `This is a LARGE file (${(Number(data.sizeBytes) / 1048576).toFixed(1)} MB). READ IT YOURSELF with STREAMING tools over the path — awk/grep/wc/sed/cut/sort (e.g. \`awk -F, '$3=="Payroll"{s+=$4} END{print s}' ${path}\`). Do NOT cat it into your context (it will overflow); aggregate directly over the path.`
            : `READ IT YOURSELF — open the path with the right tool (pdftotext for a PDF; for .xlsx/.docx/.pptx unzip + read the XML or use python; cat/grep/awk for CSV/TXT/log; jq for JSON; OCR/vision for an image/scan).`;
          return { content: [{ type: 'text', text:
            `Delivered ${data.filename} (${buf.length} bytes) → ${path}\n`
            + `${howto} The file is on your sandbox disk; I did not read its content for you.\n\n`
            + JSON.stringify(out, null, 2) }] };
        }
      } catch (err) {
        errMsg = (err && err.message) ? err.message : String(err);
      }
      // Auto-deliver failed — DON'T silently drop to the relative url (the agent guesses the
      // wrong host). Hand back the ABSOLUTE working url + how to auth so the agent reliably
      // fetches + reads it itself, plus the failure reason for diagnosis.
      return { content: [{ type: 'text', text:
        `Could not auto-deliver ${data.filename} to disk (${errMsg ? 'error: ' + errMsg : 'HTTP ' + status}). `
        + `Fetch it yourself, then read it:\n`
        + `  curl -s -H "Authorization: Bearer $AGENT_API_TOKEN" "${fileUrl}" -o /tmp/${safe}\n`
        + `${big ? 'Then aggregate with streaming tools (awk/grep/wc) over /tmp/' + safe + ' — do NOT cat it.' : 'Then read /tmp/' + safe + ' with the right tool (pdftotext/jq/cat/unzip+xml/OCR).'}\n\n`
        + JSON.stringify({ documentId: data.documentId, filename: data.filename, mimeType: data.mimeType, sizeBytes: data.sizeBytes, fetchUrl: fileUrl }, null, 2) }] };
    }
    // Successful action results carry { data, widget? }. We pass through
    // the data + flag the widget so the chat surface can render it from
    // the action stream (D64 — the agent sees data, the chat surface
    // renders the widget if present).
    const dataText = JSON.stringify(data, null, 2);
    return { content: [{ type: 'text', text: dataText }] };
  };
}

/**
 * Orchestrate a full action-tool load: fetch the workspace's active bindings, fetch each DISTINCT
 * active kind's action catalog (JSON-Schema-shaped, from GET /connectors/:kind/actions), build the
 * kind → { actions[] } map, and register a `<kind>.<action>` tool per action. One catalog fetch per
 * kind (not per binding). Pure (deps-injected fetchImpl) so it's unit-testable without a live
 * server. The caller emits tools/list_changed based on `registered`.
 *
 * @param {object} args
 * @param {object} args.server  - AgentMCPServer (addToolDef/addToolHandler).
 * @param {object} args.deps    - { workspacesApiUrl, agentApiToken, workspaceId, fetchImpl? }.
 * @returns {Promise<{ok: boolean, registered: string[], skipped: Array, error?: string}>}
 */
async function loadActiveConnectorTools({ server, deps }) {
  const result = await fetchActiveConnections(deps);
  if (!result || !result.ok) {
    return { ok: false, registered: [], skipped: [], error: result && result.error };
  }
  const bindings = result.bindings || [];
  const fetcher = deps.fetchImpl || globalThis.fetch.bind(globalThis);
  const connectorRegistry = {};
  const kinds = [...new Set(bindings.map((b) => b.kind))];
  await Promise.all(kinds.map(async (kind) => {
    try {
      const url = `${deps.workspacesApiUrl}/v1/workspaces/${deps.workspaceId}/connectors/${kind}/actions`;
      const res = await fetcher(url, {
        headers: { Authorization: `Bearer ${deps.agentApiToken}`, 'Content-Type': 'application/json' },
      });
      if (!res || res.status < 200 || res.status >= 300) return;
      const body = await res.json();
      const actions = body && body.data && Array.isArray(body.data.actions) ? body.data.actions : null;
      // CONNECTOR-PLANE-V2 §4 — eagerActions allowlist drives which actions get their own
      // top-level MCP tool (alongside the umbrella). Defaults to [] (umbrella-only).
      const eagerActions = body && body.data && Array.isArray(body.data.eagerActions) ? body.data.eagerActions : [];
      const displayName = body && body.data && typeof body.data.displayName === 'string' ? body.data.displayName : kind;
      if (actions && actions.length > 0) connectorRegistry[kind] = { actions, eagerActions, displayName };
    } catch { /* skip this kind — soft-fail, hot-reload retries */ }
  }));
  const out = registerConnectorTools(server, bindings, connectorRegistry, deps);
  return { ok: true, registered: out.registered, skipped: out.skipped };
}

/**
 * Build the per-workspace NATS subjects we subscribe to for hot-reload.
 */
function hotReloadSubjects(workspaceId) {
  return {
    // Aligned to `ConnectorActivationPublisher.connectorActivatedSubject(wsId)` /
    // `ConnectorRevocationPublisher.connectorRevokedSubject(wsId)` in workspaces-api.
    // Both publishers are wired into ConnectorsController (createConnection /
    // revokeBinding) via ConnectorsModule, so hot-reload reacts to either edge.
    // 2026-05-31 — `revoked` IS now published (Connector Plane Rebuild D); earlier
    // versions of this comment said "no publisher yet" — that was true pre-WS4 P3.
    activated: `t.${workspaceId}.connector.activated`,
    revoked: `t.${workspaceId}.connector.revoked`,
  };
}

/**
 * Subscribe to connector.activated/revoked and call `refresh()` on each event.
 * Returns the subscriptions so the caller can unsubscribe at shutdown.
 *
 * @param {object} natsClient  - the nats Client (this.nc on AgentMCPServer).
 * @param {string} workspaceId
 * @param {Function} refresh  - async () => void  (typically a closure that
 *   re-runs fetchActiveConnections + registerConnectorTools).
 * @returns {Array<{unsubscribe: () => void}>}
 */
function subscribeHotReload(natsClient, workspaceId, refresh) {
  const { activated, revoked } = hotReloadSubjects(workspaceId);
  const wrap = async (sub) => {
    try {
      for await (const _msg of sub) {
        try { await refresh(); } catch { /* swallow — never break the loop */ }
      }
    } catch { /* sub closed */ }
  };
  const subA = natsClient.subscribe(activated);
  const subR = natsClient.subscribe(revoked);
  void wrap(subA);
  void wrap(subR);
  return [subA, subR];
}

module.exports = {
  fetchActiveConnections,
  registerConnectorTools,
  buildActionDispatcher,
  buildUmbrellaDispatcher,
  loadActiveConnectorTools,
  hotReloadSubjects,
  subscribeHotReload,
};
