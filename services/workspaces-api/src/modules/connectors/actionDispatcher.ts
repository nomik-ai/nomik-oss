// 🔵 APPLICATION — shared connector action dispatch.
//
// One function called by two callers:
//   1. ConnectorsController.dispatchAction  — HTTP path (agent MCP tool call).
//   2. ConnectorActionBroker                 — NATS path (automation rule firing).
//
// Why a shared helper: the dispatch pipeline is non-trivial (binding lookup
// → connector lookup → input validation → vault decrypt → handler invoke).
// Duplicating it across HTTP + broker invites drift the moment one path adds
// a new refusal branch.
//
// RLS contract:
//   - Both callers run inside `db.runInWorkspace({ workspaceId, principalId })`
//     so every db.query inside the helper sees `app.current_workspace`.
//   - The helper does NOT bind RLS itself. Callers must pre-bind.
//   - This matches the HTTP middleware semantics (workspaceContext binds before
//     the controller method runs) and the broker's per-firing scope.
//
// Refusal codes are strings the broker writes verbatim into
// workspace.automation_execution.outcome (migration 114). The HTTP controller
// maps them to HTTP status codes via DISPATCH_HTTP_STATUS.

import { decryptSecretMulti, evaluateGate, evaluateEgressCoupling, approvalExpiry, IDENTITY_ERROR_CODES } from '@nomik/platform';
// D-GOAL-8 pause-and-ask — the goal boundary gate policy (pure). The dispatcher feeds it alongside
// evaluateGate so a breached goal boundary tightens the gate; the boundary STATE is resolved by the
// caller (ConnectorsController via resolveGoalBoundarySignal), the dispatcher only consumes the policy.
import { escalateGateOnBreach } from '../goals/domain/boundary';
import type { Database, AutonomyPosture, RiskCategory, TypedAction, EgressContext, ActionCoupling, GateDecision } from '@nomik/platform';
import type { Logger } from 'winston';
import { getConnector } from './registry';
import { ensureFreshOAuthCredential } from './oauthRefresh';
import { connectorVaultAadCandidates } from './vaultAad';
import { appEnv } from '../../infrastructure/config/environment';
import { resolveRiskCategory, buildEvidenceSummary } from './risk';
import type { ActionApprovalRepository } from '../approvals/ActionApprovalRepository';
import type { MandateSpend } from './notifySpend';
import type { ActionGrantRepositoryContract } from '../approvals/ActionGrantRepository';
import type { AuthMethod, ConnectorActionContext, ConnectorKind } from './types';
import { ConnectionResolver, type ResolvedBinding } from './ConnectionResolver';

// Bound a connector action so a hung external provider can't hang the agent's
// turn (HTTP/MCP path) or wedge an automation firing (broker path). Soft timeout:
// the dispatcher stops waiting + reports 'external-error'; the underlying fetch
// is not aborted (leaks until the OS/provider socket timeout — a true abort would
// thread an AbortSignal through ConnectorActionContext into each adapter). Tunable.
const CONNECTOR_ACTION_TIMEOUT_MS = appEnv.connectors.actionTimeoutMs;

export type DispatchErrorCode =
  | 'binding-not-found'
  | 'connection-not-active'
  // CONNECTOR-PRINCIPAL-BINDING §7.2 — the resolved binding is personal to a
  // DIFFERENT principal than the (trusted) acting principal. The HTTP layer
  // collapses this to binding-not-found for agent callers (anti-enumeration,
  // D-CPB-24); the rich code is for the audit row + authorized-human UI.
  | 'principal-binding-mismatch'
  | 'unknown-connector'
  | 'unknown-action'
  | 'invalid-action-input'
  | 'vault-ref-missing'
  | 'vault-row-missing'
  | 'vault-decrypt-failed'
  | 'credential-refresh-failed'
  // ACTION-APPROVAL-GATE.md: the action was held for human approval (not an
  // error — a pending state; HTTP 202) or denied as human-only (HTTP 403).
  | 'approval-required'
  // Auto-idempotency surface: the dispatcher matched an existing approval row
  // for this exact (agent, kind, action, input) tuple. The row was already
  // approved/carrying-out (still in flight — wait) or failed (return prior
  // failure detail). For executed the result is returned as success directly
  // (DispatchSuccess.code='idempotent-executed', see below).
  | 'approval-in-flight'
  | 'idempotent-failed'
  | 'gate-denied'
  | 'external-error';

/** HTTP status code each refusal maps to. The controller uses this; the
 *  broker uses the raw code as the audit-row outcome. Kept in lockstep so
 *  the two callers can never drift on what "binding-not-found" means. */
export const DISPATCH_HTTP_STATUS: Record<DispatchErrorCode, number> = {
  'binding-not-found': 404,
  'connection-not-active': 410,
  'principal-binding-mismatch': 403,
  'unknown-connector': 404,
  'unknown-action': 404,
  'invalid-action-input': 400,
  'vault-ref-missing': 500,
  'vault-row-missing': 500,
  'vault-decrypt-failed': 500,
  'credential-refresh-failed': 401,
  'approval-required': 202,
  'approval-in-flight': 202,
  'idempotent-failed': 502,
  'gate-denied': 403,
  'external-error': 502,
};

// Auto-idempotency: deterministic SHA-256 of the dispatch tuple so a repeat
// call from the SAME agent for the SAME action shape lands on the SAME
// approval row. Stable across process restarts (pure function of the inputs).
// The action-approval table has a partial unique index on (workspace_id,
// idempotency_key) WHERE status NOT IN ('expired','cancelled','denied'), so
// the dedup is structurally enforced at the SQL layer too — two parallel
// dispatchers can't both create a row.
import { createHash } from 'node:crypto';
function autoIdempotencyKey(args: {
  requesterId: string;
  connectorKind: string;
  actionName: string;
  input: unknown;
}): string {
  const canonical = JSON.stringify({
    r: args.requesterId,
    k: args.connectorKind,
    a: args.actionName,
    i: args.input,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Action Gate options. When present, the dispatcher evaluates the consequence
 * gate AFTER input validation and BEFORE vault decrypt + handler invoke:
 *   - allow / review → execute now (review additionally logged via the audit row).
 *   - hold           → persist a pending ApprovalRecord, return `approval-required`
 *                      WITHOUT calling the handler. The platform executes the held
 *                      action server-side on approve (the resolve endpoint calls
 *                      dispatchConnectorAction again WITHOUT a gate).
 *   - deny           → return `gate-denied` (an agent attempted a human-only action).
 * Omit entirely for the system-execute path + the operator-authored automation
 * broker (already pre-approved by rule authorship).
 */
/** D-GOAL-8 pause-and-ask (PURE, exported for test) — a breached goal boundary escalates a would-be-
 *  ALLOWED consequential action to a hold (approval). Reuses the goals-domain policy
 *  (escalateGateOnBreach: only tightens free/review→approval). Reads (no riskCategory), unbreached
 *  goals, and already-held/denied decisions pass through UNCHANGED — a breach can only tighten. */
export function escalateGateForGoalBreach(decision: GateDecision, breached: boolean, riskCategory: RiskCategory | null): GateDecision {
  if (breached && riskCategory && (decision.effect === 'allow' || decision.effect === 'review')) {
    const level = decision.effect === 'allow' ? 'free' : 'review';
    if (escalateGateOnBreach(level, true) === 'approval') return { effect: 'hold', riskCategory, gateLevel: 'approval' };
  }
  return decision;
}

/** D-GOAL-8 HARD WALL (CONDUCTOR-LOOP §G4, PURE, exported for test) — a goal whose COST BUDGET is exhausted
 *  HALTS new consequential AGENT work: the action is DENIED (not merely held), so an over-budget goal cannot
 *  keep generating approvals a human grinds through (the gap that let it burn indefinitely). Reads (no
 *  riskCategory), humans (self-authorizing), and already-denied decisions pass through UNCHANGED. The lever
 *  to clear the wall is extend-budget / close-goal, both off the spend path. Applied AFTER
 *  escalateGateForGoalBreach so the wall overrides a soft hold. */
export function haltGateForBudgetExhausted(
  decision: GateDecision,
  budgetExhausted: boolean,
  riskCategory: RiskCategory | null,
  principalType: 'human' | 'agent',
): GateDecision {
  if (budgetExhausted && riskCategory && principalType === 'agent' && decision.effect !== 'deny') {
    return {
      effect: 'deny',
      code: IDENTITY_ERROR_CODES.GOAL_BUDGET_EXHAUSTED,
      reason: 'goal cost budget exhausted — extend the budget or close the goal to proceed',
    };
  }
  return decision;
}

export interface DispatchGateOptions {
  /** Discriminated identity of the invoker — humans are self-authorizing. */
  principalType: 'human' | 'agent';
  /** The agent principal raising the action (stored on the approval record). */
  requesterId: string;
  /** The persistence the dispatcher writes a held record to. */
  approvals: ActionApprovalRepository;
  /** Standing-grant repo — checked BEFORE hold to allow approve-once-for-all
   *  semantics. If the agent has an active grant for (kind, action, verb),
   *  the dispatcher skips the hold and executes immediately. Optional so
   *  pre-grants-feature callers still work; when present, hot-path lookup. */
  grants?: ActionGrantRepositoryContract;
  /** Workspace AutonomyDial posture — relaxes non-floor categories at `auto`. */
  autonomy?: AutonomyPosture;
  /** Channel the action was raised from — the approval card + wake route here. */
  channelId?: string;
  /** next-UX P2 (goal spine) — the goal the raising turn served; stamped onto a held
   *  approval record (action_approval.goal_id). Advisory correlation, never authz. */
  goalId?: string;
  /** D-GOAL-8 pause-and-ask — true when the action's goal is over its boundary (budget breach or
   *  overdue), resolved by the caller from goalId (like egressScope). A breach escalates a would-be-
   *  allowed CONSEQUENTIAL agent action to approval. Undefined/false ⇒ no escalation (the default). */
  goalBoundaryBreached?: boolean;
  /** D-GOAL-8 HARD WALL (CONDUCTOR-LOOP §G4) — true when the action's goal has its COST BUDGET exhausted
   *  (ceiling crossed), resolved by the caller (resolveGoalBoundarySignal). A consequential agent action is
   *  then DENIED, not merely held — an over-budget goal cannot keep grinding approvals. The lever is to
   *  extend the budget or close the goal. Undefined/false ⇒ no wall (the default). */
  goalBudgetExhausted?: boolean;
  /** T0-2 / F6 — the agent's effective context EGRESS scope ({id,sensitivity}[] + grant coupling),
   *  resolved by the caller (ConnectorsController) from PostgresContextGrantRepository.egressScope.
   *  Present ONLY for context-governed agents (those holding ≥1 effective context grant); undefined
   *  for ungoverned agents + humans → the §10.4 egress check is skipped (nothing in scope to exfil). */
  egressScope?: { contexts: EgressContext[]; actionCoupling: ActionCoupling };
}

export interface DispatchActionParams {
  workspaceId: string;
  bindingId: string;
  actionName: string;
  /** Pre-parsed input — the helper re-validates against action.inputSchema. */
  input: unknown;
  /** The principal context the handler sees (HTTP: req.user → principalId;
   *  broker: rule.createdByPrincipalId). */
  principalId: string;
  /** CONNECTOR-PRINCIPAL-BINDING §7.3 — the human on whose behalf this runs, from
   *  a SERVER-TRUSTED source (the verified inbox envelope over an S2S hop), NEVER
   *  agent-supplied. Undefined/null ⇒ autonomous ⇒ personal bindings unreachable
   *  (fail-closed). Until the S2S claim is threaded (P2 S2S), this is always
   *  undefined, so personal bindings cannot be invoked via dispatch yet. */
  actingPrincipalId?: string | null;
  /** When set, enforce the Action Gate before any side-effect. */
  gate?: DispatchGateOptions;
}

export interface DispatchSuccess {
  ok: true;
  /** Discriminator for the success path. Default omitted = fresh execution.
   *  'idempotent-executed' = the request matched an existing executed approval
   *  by auto-idempotency key; `data` is the cached prior result. */
  code?: 'idempotent-executed';
  /** Approval id when this success came from idempotent recall. */
  approvalId?: string;
  data: unknown;
  widget: unknown;
  durationMs: number;
  kind: ConnectorKind;
  /** Set when this success CONSUMED a signed mandate — the spend to alert the
   *  operator about (money.spent). Only the GATED HTTP path (ConnectorsController)
   *  consumes mandates, so only it emits; the automation-broker path runs without
   *  a gate (rule-authored, pre-approved) and never sets this. */
  mandateSpend?: MandateSpend;
}

export interface DispatchFailure {
  ok: false;
  code: DispatchErrorCode;
  message: string;
  durationMs: number;
  /** Set when the failure occurred after the binding was resolved — lets the
   *  broker write a binding_id + kind on the audit row even on failure. */
  kind?: ConnectorKind;
  /** Set on code='approval-required' — the pending ApprovalRecord id the agent
   *  + UI track. The agent leaves the loop; the platform executes on approve. */
  approvalId?: string;
  /** Set on code='approval-required'/'gate-denied' — the resolved risk category. */
  riskCategory?: RiskCategory;
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — on code='approval-required',
   *  WHOSE account the held action touches, so the agent's INLINE approval card (not just the
   *  ApprovalDock) shows it to the operator at decision time. 'personal' ⇒ a member's own binding
   *  (actingAccountEmail = the provider account); 'workspace' ⇒ shared. */
  actingScope?: 'personal' | 'workspace';
  actingAccountEmail?: string;
}

export type DispatchResult = DispatchSuccess | DispatchFailure;

type BindingLookupRow = ResolvedBinding;

/** Dispatch a connector action. Caller MUST be inside a workspace-scoped
 *  context (db.runInWorkspace). Returns a typed result; never throws on
 *  expected refusals — only on programmer errors (which surface as
 *  external-error with the message preserved). */
export async function dispatchConnectorAction(
  deps: { db: Database; logger?: Logger },
  params: DispatchActionParams,
): Promise<DispatchResult> {
  const t0 = Date.now();
  const { db, logger } = deps;
  const { workspaceId, bindingId, actionName, input, principalId, actingPrincipalId } = params;

  // 1) Binding lookup — RLS-scoped, so a cross-tenant binding id is
  //    structurally invisible (FORCE RLS).
  const bindingR = await db.query<BindingLookupRow>(
    `SELECT id, workspace_id, kind, status, auth_mode, credentials_vault_ref,
            bound_principal_id, label, is_default_for_principal
       FROM workspace.connector_binding
      WHERE id = $1
      LIMIT 1`,
    [bindingId],
  );
  const binding = bindingR.rows[0];
  if (!binding || binding.workspace_id !== workspaceId) {
    return fail('binding-not-found', 'binding not found', t0);
  }
  if (binding.status !== 'active') {
    return fail(
      'connection-not-active',
      `binding is ${binding.status}; revoked/broken/pending bindings cannot dispatch actions`,
      t0,
      binding.kind,
    );
  }

  // 1b) CONNECTOR-PRINCIPAL-BINDING §7.0/§7.2 — scope enforcement via the single
  //     ConnectionResolver rule. A personal binding is invokable ONLY on behalf of
  //     the SERVER-TRUSTED acting principal. actingPrincipalId is undefined until
  //     the S2S claim is threaded (P2 S2S), so personal bindings fail-closed here
  //     today (workspace bindings are unaffected — bound_principal_id IS NULL).
  const scope = ConnectionResolver.checkScope(binding, actingPrincipalId);
  if (!scope.ok && scope.code === 'principal_binding_mismatch') {
    return fail('principal-binding-mismatch', scope.detail, t0, binding.kind);
  }

  // 2) Connector + action lookup — registry is in-process, no IO.
  const connector = getConnector(binding.kind);
  if (!connector) {
    return fail('unknown-connector', `no connector for kind=${binding.kind}`, t0, binding.kind);
  }
  const action = (connector.actions ?? []).find((a) => a.name === actionName);
  if (!action) {
    return fail('unknown-action', `connector ${binding.kind} has no action ${actionName}`, t0, binding.kind);
  }

  // 3) Input validation against the action's zod schema.
  const parsed = action.inputSchema.safeParse(input);
  if (!parsed.success) {
    return fail('invalid-action-input', parsed.error.message, t0, binding.kind);
  }

  // 3a) Per-method refinement — for cross-field requirements zod's static
  // schema can't express (e.g. gmail's "userId required when method starts
  // with users.*"). Running at the dispatcher (not just inside the handler)
  // ensures a malformed call is REJECTED upfront instead of being queued for
  // futile operator approval. The agent gets a clear actionable error +
  // self-corrects on retry instead of cycling through approval-required →
  // human-approves → execute-fails-at-provider → opaque external-error.
  if (action.refineInput) {
    const refineErr = (action.refineInput as (i: unknown) => string | null)(parsed.data);
    if (refineErr) return fail('invalid-action-input', refineErr, t0, binding.kind);
  }

  // Mandate reservation — set when a money action's spend is consumed against a
  // SIGNED mandate (atomically, in the gate block) instead of being held. The
  // budget is reserved BEFORE execution so concurrent attempts can't overspend;
  // if the action then fails to execute, every exit below reverses it via
  // reverseReservation() so a flaky/timed-out call never eats the cap.
  let mandateReservation: { grantId: string; amount: number; payee?: string; currency?: string; requesterId: string; dispatchId: string } | null = null;

  // Review-tier decision log — set when the gate returns 'review' (the `data`
  // category: PII/CRM/doc read-export under human-on-the-loop). Review = execute
  // + LOG, so the action runs now, but afterward logReview() lands a revocable
  // terminal record (the GDPR data-access trail). Captured here so the repo +
  // inputs are in scope at the post-execution success/failure points below.
  let reviewLog:
    | {
        approvals: ActionApprovalRepository;
        base: {
          workspaceId: string;
          requesterId: string;
          action: TypedAction;
          riskCategory: RiskCategory;
          evidence: { summary: string; preview?: unknown };
        };
      }
    | null = null;

  // 3b) Action Gate — the consequence check at the COMMIT POINT, before any
  //     side-effect (vault decrypt + handler). Only enforced when the caller
  //     opts in (HTTP agent/human path); the system-execute + automation-broker
  //     paths run without a gate. Humans are self-authorizing → allow.
  if (params.gate) {
    // Pass parsed.data so action.classifyRisk(input) wins over the static
    // per-action / connector-kind defaults — that's what kills the over-gating
    // on SDK-passthrough reads (gmail users.messages.list, slack
    // conversations.list, etc.). Returning null = free, gate bypassed.
    const riskCategory = resolveRiskCategory(binding.kind, action, parsed.data);
    // T0-2 / F6 / §10.4 — egress clamp + action-coupling lock for a CONTEXT-GOVERNED agent, BEFORE the
    // consequence gate: a read-only/draft grant may not act on a consequential action; special-category
    // context can't drive money/destructive; an outbound needs a sendable (non-special) context.
    // egressScope is set only for agents holding ≥1 context grant → ungoverned agents + humans skip
    // this (nothing in scope to exfil), which is what keeps the gate non-breaking for the fleet.
    if (params.gate.egressScope) {
      const ed = evaluateEgressCoupling(params.gate.egressScope.contexts, params.gate.egressScope.actionCoupling, riskCategory);
      if (!ed.ok) {
        const f = fail('gate-denied', ed.reason ?? 'egress blocked (§10.4)', t0, binding.kind);
        if (riskCategory) f.riskCategory = riskCategory;
        return f;
      }
    }
    const typedAction = {
      kind: 'connector.action' as const,
      connectorKind: binding.kind,
      bindingId: binding.id,
      actionName,
      input: parsed.data,
      summary: buildEvidenceSummary(binding.kind, actionName),
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — carry whose account this
      // action touches so the approval card can show it. Personal binding ⇒ scope='personal' +
      // the provider account (label); workspace-shared ⇒ scope='workspace' (no per-person account).
      // Persisted on the approval record's `action`, so it flows to the card exactly like bindingId.
      actingScope: (binding.bound_principal_id ? 'personal' : 'workspace') as 'personal' | 'workspace',
      ...(binding.bound_principal_id && binding.label ? { actingAccountEmail: binding.label } : {}),
    };
    let decision = evaluateGate({
      principal: { type: params.gate.principalType, id: params.gate.requesterId },
      action: typedAction,
      riskCategory,
      ctx: { workspaceId, channelId: params.gate.channelId, autonomy: params.gate.autonomy },
    });
    // D-GOAL-8 pause-and-ask — a breached goal boundary escalates a would-be-ALLOWED consequential action
    // to a hold (approval), routing it through the SAME hold machinery below (approval card + wake).
    decision = escalateGateForGoalBreach(decision, params.gate.goalBoundaryBreached ?? false, riskCategory);
    // D-GOAL-8 HARD WALL — a goal whose cost budget is exhausted denies new consequential work outright
    // (overrides a soft hold), so an over-budget goal cannot keep grinding approvals (CONDUCTOR-LOOP §G4).
    decision = haltGateForBudgetExhausted(decision, params.gate.goalBudgetExhausted ?? false, riskCategory, params.gate.principalType);
    if (decision.effect === 'deny') {
      const f = fail('gate-denied', decision.reason, t0, binding.kind);
      if (riskCategory) f.riskCategory = riskCategory;
      return f;
    }
    if (decision.effect === 'hold') {
      // One stable dispatch key per (requester, kind, action, input) — the
      // idempotency token for BOTH the mandate-consume lock (retry can't double-
      // pay) and the approval-create dedup below (retry can't pile fresh cards).
      const dispatchKey = autoIdempotencyKey({
        requesterId: params.gate.requesterId,
        connectorKind: binding.kind,
        actionName,
        input: parsed.data,
      });
      // Standing-grant check — "approve once, future calls pass through."
      // The operator approved this (kind, action, verb) at some prior point;
      // the resulting grant authorizes future invocations of the same scope
      // without a fresh approval card. The verb (e.g. "send" for
      // gmail_api.users.messages.send) is the grant's scope boundary —
      // coarser than the input-hash idempotency below so e.g. "send to a@x"
      // and "send to b@x" both honor the same "gmail send" grant. Reads
      // never get here (resolveRiskCategory returns null upstream); only
      // gated writes/sends/admin pass through this check.
      let grantHit = false;
      if (params.gate.grants && action.classifyVerb) {
        const verb = (action.classifyVerb as (i: unknown) => string | null)(parsed.data);
        if (verb) {
          const grant = await params.gate.grants.findActive({
            workspaceId,
            requesterId: params.gate.requesterId,
            connectorKind: binding.kind,
            actionName,
            verb,
          });
          if (grant) {
            logger?.info?.('action_grant.bypass_hold', {
              workspaceId,
              requesterId: params.gate.requesterId,
              connectorKind: binding.kind,
              actionName,
              verb,
              grantId: grant.id,
            });
            grantHit = true;
            // Fall out of the hold branch — the code AFTER the `if
            // (params.gate)` block (vault decrypt + handler) runs normally.
          }
        }
      }
      if (grantHit) {
        // Grant authorizes this call — skip the rest of the hold flow.
        // Falling out of the if-block lets vault+handler run.
      } else {

      // Mandate check — a money action covered by a SIGNED mandate consumes its
      // budget atomically (tryConsume) and bypasses the hold, exactly like a
      // standing grant but metered. Over-cap / wrong-payee / exhausted → fall
      // through to the approval card, annotated with the reason. Dormant until a
      // connector exposes classifyAmount; until then money actions hold as today.
      let mandateDeniedReason: string | undefined;
      const classifyAmount = action.classifyAmount;
      if (params.gate.grants && action.classifyVerb && classifyAmount && riskCategory === 'money') {
        const verb = (action.classifyVerb as (i: unknown) => string | null)(parsed.data);
        const money = classifyAmount(parsed.data);
        // Require an identifiable payee: a mandated money movement must be
        // attributable in the debit ledger. An unresolvable-recipient transfer
        // (even under an 'any'-payee mandate) falls through to an approval card
        // rather than being metered against a mandate as an unattributed debit.
        if (verb && money && money.amount > 0 && money.payee) {
          const mandate = await params.gate.grants.findActiveMandate({
            workspaceId,
            requesterId: params.gate.requesterId,
            connectorKind: binding.kind,
            actionName,
            verb,
          });
          if (mandate) {
            const consume = await params.gate.grants.tryConsume({
              grantId: mandate.id,
              workspaceId,
              amount: money.amount,
              dispatchId: dispatchKey,
              currency: money.currency,
              payee: money.payee,
            });
            if (consume.ok) {
              logger?.info?.('action_mandate.bypass_hold', {
                workspaceId,
                requesterId: params.gate.requesterId,
                connectorKind: binding.kind,
                actionName,
                mandateId: mandate.id,
                amount: money.amount,
                consumed: consume.consumed,
                debitId: consume.debitId,
              });
              mandateReservation = { grantId: mandate.id, amount: money.amount, payee: money.payee, currency: money.currency, requesterId: params.gate.requesterId, dispatchId: dispatchKey };
              // Reserved — fall through to execute (vault+handler), like a grant.
            } else if (consume.duplicate) {
              // A retry of an already-executed mandated payment — do NOT re-consume
              // or re-execute (the original ran and wasn't reversed). Return the
              // idempotent-executed signal so the agent sees "done", not a dup card.
              logger?.info?.('action_mandate.idempotent_duplicate', {
                workspaceId, connectorKind: binding.kind, actionName, mandateId: mandate.id,
              });
              return {
                ok: true,
                code: 'idempotent-executed',
                durationMs: Date.now() - t0,
                kind: binding.kind,
                data: null,
                widget: undefined,
              };
            } else {
              mandateDeniedReason = consume.reason;
            }
          }
        }
      }

      if (!mandateReservation) {
      // Auto-idempotency: the stable dispatchKey computed above (requester, kind,
      // action, input-hash). Repeat dispatches from the SAME agent for the SAME
      // action shape collapse onto the existing row — the platform stops queueing
      // duplicates and (when the existing row is past pending) returns the live
      // outcome directly. Enforcement at the platform level for a behavioral
      // failure no persona rule reliably catches: agents (and operators) tend to
      // retry-on-uncertainty, which used to create a fresh approval row per retry.
      const idempotencyKey = dispatchKey;
      const record = await params.gate.approvals.create({
        workspaceId,
        requesterId: params.gate.requesterId,
        action: typedAction,
        riskCategory: decision.riskCategory,
        gateLevel: 'approval',
        evidence: {
          summary: mandateDeniedReason
            ? `${typedAction.summary} (mandate: ${mandateDeniedReason})`
            : typedAction.summary,
          preview: parsed.data,
        },
        channelId: params.gate.channelId,
        goalId: params.gate.goalId,
        expiresAt: approvalExpiry(),
        idempotencyKey,
      });
      // Branch on the record's CURRENT status (the repo's create() dedups
      // and returns the existing row when one matches the key + isn't
      // terminal-denied/expired/cancelled). Pre-existing executed → return
      // result directly; pre-existing failed → return the failure; in-flight
      // → tell the agent it's still moving; pending → standard hold message.
      if (record.status === 'executed') {
        const result = record.result as { data?: unknown; widget?: unknown } | null;
        return {
          ok: true,
          code: 'idempotent-executed',
          durationMs: Date.now() - t0,
          kind: binding.kind,
          data: (result?.data ?? null),
          widget: result?.widget ?? undefined,
          approvalId: record.id,
        };
      }
      if (record.status === 'failed') {
        const f = fail('idempotent-failed', record.failureDetail || 'prior execution failed', t0, binding.kind);
        if (decision.riskCategory) f.riskCategory = decision.riskCategory;
        f.approvalId = record.id;
        return f;
      }
      if (record.status === 'approved' || record.status === 'carrying-out') {
        return {
          ok: false,
          code: 'approval-in-flight',
          message: `approved (${record.status}); platform is executing — wait for the typed envelope on approval ${record.id}`,
          durationMs: Date.now() - t0,
          kind: binding.kind,
          approvalId: record.id,
          riskCategory: decision.riskCategory,
        };
      }
      // pending
      return {
        ok: false,
        code: 'approval-required',
        message: `held for ${decision.riskCategory} approval (id ${record.id})`,
        durationMs: Date.now() - t0,
        kind: binding.kind,
        approvalId: record.id,
        riskCategory: decision.riskCategory,
        // Accountability UX — surface WHOSE account, so the inline approval card can show it.
        actingScope: binding.bound_principal_id ? 'personal' : 'workspace',
        ...(binding.bound_principal_id && binding.label ? { actingAccountEmail: binding.label } : {}),
      };
      }  // close if (!mandateReservation) — a mandate-reserved call skips the hold
      }  // close else-block (grant-bypass takes the if-true branch above)
    }
    if (decision.effect === 'review' && riskCategory) {
      // Data-category action under human-on-the-loop: it executes now, but we
      // persist a revocable decision-log record after it runs (below) so the
      // operator surface + immutable audit answer "which data-touching actions
      // ran, by whom, with what outcome" — the GDPR data-access trail.
      reviewLog = {
        approvals: params.gate.approvals,
        base: {
          workspaceId,
          requesterId: params.gate.requesterId,
          action: typedAction,
          riskCategory,
          evidence: { summary: typedAction.summary, preview: parsed.data },
        },
      };
    }
    // 'review' + 'allow' (and grant-bypass) fall through to execute now.
    // 'review' additionally lands a terminal decision-log row via logReview()
    // at the post-execution success/failure points (the async-review digest is P5).
  }

  // Reverse a mandate reservation on ANY failure between reserving the spend and
  // the action succeeding — a flaky binding / decrypt / oauth / provider error
  // must never leave the cap permanently consumed for a payment that didn't
  // happen. Idempotent (nulls the reservation) so it can't double-reverse, and a
  // no-op when nothing was reserved (the common, non-money path).
  const reverseReservation = async (): Promise<void> => {
    if (!mandateReservation || !params.gate?.grants) return;
    const res = mandateReservation;
    mandateReservation = null;
    try {
      await params.gate.grants.reverseConsume({ grantId: res.grantId, workspaceId, amount: res.amount, dispatchId: res.dispatchId, payee: res.payee });
      logger?.info?.('action_mandate.reversed_on_failure', {
        workspaceId, connectorKind: binding.kind, actionName, grantId: res.grantId, amount: res.amount,
      });
    } catch (e) {
      logger?.error?.('action_mandate.reverse_failed', {
        grantId: res.grantId, amount: res.amount, error: e instanceof Error ? e.message : String(e),
      });
    }
  };

  // 4) Vault decrypt — AAD bound to workspaceId.
  if (!binding.credentials_vault_ref) {
    await reverseReservation();
    return fail('vault-ref-missing', 'binding has no vault ref; this is a bug in connect/derive', t0, binding.kind);
  }
  let credential: unknown;
  try {
    const r = await db.query<{ ciphertext: string | Buffer }>(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
      [workspaceId, binding.credentials_vault_ref],
    );
    const row = r.rows[0];
    if (!row) {
      await reverseReservation();
      return fail('vault-row-missing', `vault row missing for ${binding.credentials_vault_ref}; binding orphaned`, t0, binding.kind);
    }
    const wire = typeof row.ciphertext === 'string' ? row.ciphertext : row.ciphertext.toString('utf8');
    const cleartext = decryptSecretMulti(wire, connectorVaultAadCandidates({ workspaceId, bindingId: binding.id, boundPrincipalId: binding.bound_principal_id }));
    // Decrypted payload is the JSON the connector stashed (api key string
    // for LLM kinds, access-token object for OAuth). Attempt JSON parse;
    // on failure, surface the raw string (LLM api-key path stores it plain).
    try { credential = JSON.parse(cleartext); }
    catch { credential = cleartext; }
  } catch (err) {
    await reverseReservation();
    return fail(
      'vault-decrypt-failed',
      `vault decrypt failed: ${err instanceof Error ? err.message : String(err)}`,
      t0,
      binding.kind,
    );
  }

  // 4b) OAuth token refresh — keep long-running bindings alive past access-token
  //     expiry. No-op for api-key creds + OAuth creds without a refresh token.
  //     Runs inside the caller's workspace scope so the vault write-back +
  //     broken-status update respect RLS.
  try {
    credential = await ensureFreshOAuthCredential(
      { db, logger },
      { workspaceId, bindingId: binding.id, vaultRef: binding.credentials_vault_ref, connector, credential, boundPrincipalId: binding.bound_principal_id },
    );
  } catch (err) {
    await reverseReservation();
    return fail(
      'credential-refresh-failed',
      `oauth token refresh failed for ${binding.kind}: ${err instanceof Error ? err.message : String(err)}`,
      t0,
      binding.kind,
    );
  }

  // 5) Handler invoke. The handler can throw — we trap and report as
  //    'external-error' (the connector's failure mode is opaque to us).
  try {
    // One controller drives BOTH the true abort and the backstop. On timeout it
    // aborts: adapters that forward ctx.signal to fetch (all REST-passthrough
    // ones) cancel the in-flight request; SDK adapters that ignore it are still
    // bounded by the race below. The abort reason surfaces as 'external-error'.
    const ac = new AbortController();
    const actionTimer = setTimeout(
      () => ac.abort(new Error(`connector action for '${binding.kind}' exceeded ${CONNECTOR_ACTION_TIMEOUT_MS}ms`)),
      CONNECTOR_ACTION_TIMEOUT_MS,
    );
    const result = await Promise.race([
      action.handler(parsed.data, {
        bindingId: binding.id,
        workspaceId,
        principalId,
        authMode: binding.auth_mode,
        credential,
        db: db as unknown as ConnectorActionContext['db'],
        signal: ac.signal,
      }),
      new Promise<never>((_, reject) => {
        ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
      }),
    ]).finally(() => clearTimeout(actionTimer));
    // Best-effort last_used_at stamp — non-blocking; failure here doesn't
    // affect the action result (the action succeeded).
    db.query(
      `UPDATE workspace.connector_binding SET last_used_at = now() WHERE id = $1`,
      [binding.id],
    ).catch(() => { /* swallow */ });
    // Review-tier decision log — fire-and-forget so it never adds latency to,
    // or fails, an action that already succeeded (the durable truth is the row).
    if (reviewLog) {
      void reviewLog.approvals
        .logReview({ ...reviewLog.base, result: result.data })
        .catch((e) => logger?.warn?.('review-log (executed) failed', { error: e instanceof Error ? e.message : String(e) }));
    }
    // CONFIRM the mandate reservation now the payment handler succeeded — this is
    // the completion signal the leak detector reads (an unconfirmed reservation
    // past the action timeout is crash-leaked). Fire-and-forget: a missed confirm
    // only yields a benign operator flag, never affects the done payment.
    if (mandateReservation && params.gate?.grants) {
      const res = mandateReservation;
      void params.gate.grants
        .confirmDispatch({ grantId: res.grantId, workspaceId, dispatchId: res.dispatchId })
        .catch((e) => logger?.warn?.('mandate confirm failed', { error: e instanceof Error ? e.message : String(e) }));
    }
    return {
      ok: true,
      data: result.data,
      widget: (result as { widget?: unknown }).widget,
      durationMs: Date.now() - t0,
      kind: binding.kind,
      // A kept mandate reservation = a real autonomous payment → surface it so the
      // caller can alert the operator (money.spent). The action already succeeded.
      ...(mandateReservation
        ? {
            mandateSpend: {
              requesterId: mandateReservation.requesterId,
              amount: mandateReservation.amount,
              currency: mandateReservation.currency,
              payee: mandateReservation.payee,
              connectorKind: binding.kind,
              grantId: mandateReservation.grantId,
            },
          }
        : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // The action failed AFTER its spend was reserved — restore the budget.
    await reverseReservation();
    // Review-tier decision log — record the failed outcome too (fire-and-forget).
    if (reviewLog) {
      void reviewLog.approvals
        .logReview({ ...reviewLog.base, failureDetail: msg })
        .catch((e) => logger?.warn?.('review-log (failed) failed', { error: e instanceof Error ? e.message : String(e) }));
    }
    logger?.warn?.('connector action dispatch failed at provider', {
      kind: binding.kind,
      actionName,
      bindingId: binding.id,
      error: msg,
    });
    return fail(
      'external-error',
      `${binding.kind}.${actionName} failed at the provider: ${msg}`,
      t0,
      binding.kind,
    );
  }
}

function fail(
  code: DispatchErrorCode,
  message: string,
  t0: number,
  kind?: ConnectorKind,
): DispatchFailure {
  return { ok: false, code, message, durationMs: Date.now() - t0, kind };
}

// findFirstActiveBinding was REMOVED (CONNECTOR-PRINCIPAL-BINDING §0.5 B5 / D-CPB-19):
// it selected `ORDER BY created_at ASC` with NO scope filter, so once principal-bound
// rows exist its oldest match could be a member's PERSONAL token — used autonomously by
// the broker. By-kind resolution now goes through ConnectionResolver.resolveByKind, which
// applies the scope precedence (and, for the autonomous broker's NULL acting principal,
// returns workspace-shared bindings only — never a personal one).
