// Action Gate — the consequential-action authorization primitive.
//
// Spec: docs/specs/ACTION-APPROVAL-GATE.md. This module is the unification of
// the two previously-dormant gate vocabularies:
//   - connectors/types.ts  GATE_CLASSES (money|outbound|destructive|access|org|release)
//                           → the RISK CATEGORY axis (what KIND of effect).
//   - capabilities/index.ts GateClass    (free|approval|human-only)
//                           → the GATE LEVEL axis (how much oversight).
//
// `evaluateGate()` (policy.ts) composes the two into a decision at the action
// COMMIT POINT — orthogonal to `can()` (authz: who-may-attempt). It is pure: all
// I/O (autonomy posture, the approval store) is fetched by the caller and passed
// in. Engine-agnostic by design — every engine's actions pass the same gate.
//
// Trust boundary: zod parses any wire-shaped value (an ApprovalRecord read back
// from PG/KV, a TypedAction off NATS) against these schemas; the TS types are
// derived from the schemas so static + runtime checks never drift.

import { z } from 'zod';

// ── Risk category — WHAT kind of consequential effect ─────────────────────────
// Extends connectors GATE_CLASSES with `data` (regulated/PII read-export). The
// implicit "no category" (a non-consequential action) is represented as `null`
// at the call site, never as a member here.
export const RISK_CATEGORIES = [
  'money', // spend / move funds (Stripe, Brex, banking)
  'outbound', // external comms (email, Slack post, SMS, voice)
  'destructive', // irreversible deletes / infra teardown
  'access', // grant / change permissions
  'org', // membership + agent lifecycle (hire/retire)
  'release', // deploy / publish / activate a workflow
  'data', // regulated / PII read or export
] as const;
export type RiskCategory = (typeof RISK_CATEGORIES)[number];
export const RiskCategorySchema = z.enum(RISK_CATEGORIES);

// ── Gate level — HOW MUCH oversight a consequential action needs ──────────────
// Extends capabilities GateClass with `review` (human-on-the-loop: execute now,
// log for async review — the medium tier).
export const GATE_LEVELS = [
  'free', // auto — execute immediately, no record
  'review', // execute now + log a revocable record (human-on-the-loop)
  'approval', // synchronous hold — a human must approve before it runs
  'human-only', // the agent can NEVER perform it, even approved (the human does it)
] as const;
export type GateLevel = (typeof GATE_LEVELS)[number];
export const GateLevelSchema = z.enum(GATE_LEVELS);

/** Gate levels that produce a persisted ApprovalRecord (everything but `free`). */
export const RECORDED_GATE_LEVELS = ['review', 'approval', 'human-only'] as const;
export type RecordedGateLevel = (typeof RECORDED_GATE_LEVELS)[number];
export const RecordedGateLevelSchema = z.enum(RECORDED_GATE_LEVELS);

// ── AutonomyDial posture — the per-workspace context the policy reads ─────────
// Mirror of workspace.workspace_autonomy.posture (migration 042). Each axis is
// operator-set; `auto` means "the fleet may act without a hold" for that axis.
export const AUTONOMY_LEVELS = ['suggest', 'one-click', 'auto'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];
export const AutonomyLevelSchema = z.enum(AUTONOMY_LEVELS);

export const AUTONOMY_KEYS = ['money', 'releases', 'outbound', 'code', 'data', 'routine'] as const;
export type AutonomyKey = (typeof AUTONOMY_KEYS)[number];

export const AutonomyPostureSchema = z
  .object({
    money: AutonomyLevelSchema,
    releases: AutonomyLevelSchema,
    outbound: AutonomyLevelSchema,
    code: AutonomyLevelSchema,
    data: AutonomyLevelSchema,
    routine: AutonomyLevelSchema,
  })
  .partial();
export type AutonomyPosture = z.infer<typeof AutonomyPostureSchema>;

// ── TypedAction — a REPLAYABLE description of the held effect ──────────────────
// Replaces the free-text `action: string` of the old approval. Carries enough to
// re-execute server-side on approve (the load-bearing inversion, D-AG-5): the
// platform runs the action; the agent never re-performs it.
export const ACTION_KINDS = [
  'connector.action', // a workspaces-api connector dispatch (the #1 chokepoint)
  'agent.hire', // request_agent — provision an agent on approve (org)
  'workflow.activate', // activate/publish a workflow proposal (release)
  'records.action', // a records-plane write (B1 §8); risk resolved per-op (data | destructive)
  'connector.revoke', // agent-initiated binding revoke (access); carried out by the executor on approve
  'record.schema', // agent-initiated schema change (define type / rename / promote field) — release-class
  'module.manage', // agent-initiated suite module install/uninstall — release-class
  'external_agent.manage', // agent-initiated external/BYO agent register/revoke — risk per-op (org | access)
  'autonomy.set', // BUCKET B — agent PROPOSES an autonomy-dial change; a human commits (access; never dial-relaxed)
  'member.manage', // BUCKET B — agent PROPOSES a membership invite/change-role/remove; a human commits (org)
  'workspace.update', // BUCKET B — agent PROPOSES a workspace settings change (name/description); a human commits (access)
  'adhoc', // free-text request_approval fallback (no server-execute)
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export const TypedActionSchema = z
  .object({
    kind: z.enum(ACTION_KINDS),
    /** Connector kind for connector.action (e.g. 'slack', 'stripe'). */
    connectorKind: z.string().min(1).optional(),
    /** Binding the action runs against (connector.action). */
    bindingId: z.string().min(1).optional(),
    /** Action name on the connector (e.g. 'api', 'request', 'gmail_api'). */
    actionName: z.string().min(1).optional(),
    /** The replayable input payload (the passthrough body). */
    input: z.unknown().optional(),
    /** Human-readable one-liner for the card + audit. */
    summary: z.string().optional(),
    /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — whose identity this
     *  connector action acts as, so the approval card can show the approver WHICH account it
     *  touches before they say yes. `actingScope` = 'personal' (a member's own binding) |
     *  'workspace' (shared); `actingAccountEmail` = the provider account (binding.label) for a
     *  personal binding. Both optional + only set for connector.action; the schema is `.strict()`
     *  so they MUST be declared here or they'd be stripped before reaching the card. */
    actingScope: z.enum(['personal', 'workspace']).optional(),
    actingAccountEmail: z.string().optional(),
  })
  .strict();
export type TypedAction = z.infer<typeof TypedActionSchema>;

// ── Approval record — structured, scoped, expiring, auditable ─────────────────
//
// 8 storable statuses + 1 implicit pre-creation `init` (transient, never persisted)
// = the 9-state machine of APPROVAL-FLOW-REDESIGN.md v0.2 §4.1. The semantic
// names `resolved-approve` / `resolved-deny` (spec D-AP-7) map 1:1 to the wire
// values `approved` / `denied` — wire-compat with every in-flight KV+PG row.
// `carrying-out` and `cancelled` are net-new (additive; old consumers tolerate).
export const APPROVAL_STATUSES = [
  'pending', // awaiting a decision
  'approved', // decided yes — execution may follow (semantic: resolved-approve)
  'denied', // decided no (semantic: resolved-deny)
  'expired', // pending past expiresAt (no infinite waiting)
  'executed', // approved AND the held action ran (result captured)
  'failed', // approved but the held action threw on execution
  'carrying-out', // approved + platform-execute in flight (v0.2 D-AP-7; D-AG-5 server-execute)
  'cancelled', // requester retracted before resolution (v0.2 D-AP-11 approval_cancel)
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);

export const APPROVAL_AUDIT_EVENTS = [
  'requested',
  'approved',
  'denied',
  'expired',
  'executed',
  'failed',
  'carrying-out', // v0.2 — platform began executing the held action
  'cancelled', // v0.2 — requester retracted
] as const;
export type ApprovalAuditEvent = (typeof APPROVAL_AUDIT_EVENTS)[number];

export const ApprovalAuditEntrySchema = z
  .object({
    at: z.string().datetime({ offset: true }),
    event: z.enum(APPROVAL_AUDIT_EVENTS),
    /** Principal id that caused the entry (the agent on `requested`, the human
     *  on `approved`/`denied`, `system` on `executed`/`expired`). */
    by: z.string().optional(),
    detail: z.string().optional(),
  })
  .strict();
export type ApprovalAuditEntry = z.infer<typeof ApprovalAuditEntrySchema>;

export const ApprovalEvidenceSchema = z
  .object({
    /** One-line "To: x · Subject: y" / "$40,000 to ACME" the operator decides on. */
    summary: z.string(),
    /** Optional richer preview (a diff, the full args) for the expanded card. */
    preview: z.unknown().optional(),
  })
  .strict();
export type ApprovalEvidence = z.infer<typeof ApprovalEvidenceSchema>;

// v0.2 — the explicit backend discriminator that replaces the implicit
// `risk_category` sniff at MessageRow.tsx:206 (REDESIGN §C8). Always set on new
// records; OPTIONAL in the schema for in-flight rows that pre-date the field.
export const APPROVAL_BACKENDS = ['kv', 'pg'] as const;
export type ApprovalBackend = (typeof APPROVAL_BACKENDS)[number];
export const ApprovalBackendSchema = z.enum(APPROVAL_BACKENDS);

export const ApprovalRecordSchema = z
  .object({
    id: z.string().min(1), // a-<uuid>
    workspaceId: z.string().min(1),
    requesterId: z.string().min(1), // the agent principal id
    action: TypedActionSchema,
    riskCategory: RiskCategorySchema,
    gateLevel: RecordedGateLevelSchema,
    evidence: ApprovalEvidenceSchema,
    channelId: z.string().optional(), // where it was raised; the wake routes back here
    /** v0.2 D-AP-7 — thread the widget was attached to (for thread-scoped raises). */
    threadId: z.string().optional(),
    /** v0.2 D-AP-7 — message the widget was attached to (for in-channel pinning). */
    messageId: z.string().optional(),
    status: ApprovalStatusSchema,
    approverId: z.string().optional(),
    decidedAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 — when the platform started executing the held action (D-AG-5). */
    carryingOutStartedAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 — when the held action's execution succeeded. */
    executedAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 — when the held action's execution threw / was aborted. */
    failedAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 — when expiry sweep flipped pending → expired. */
    expiredAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 D-AP-11 — when the requester retracted via approval_cancel. */
    cancelledAt: z.string().datetime({ offset: true }).optional(),
    /** v0.2 D-AP-11 — free-text rationale the requester gave on cancel. */
    cancelReason: z.string().optional(),
    expiresAt: z.string().datetime({ offset: true }),
    result: z.unknown().optional(), // the held action's execution result
    /** v0.2 — free-text reason a held action's execution threw (R-X10/F1.3). */
    failureDetail: z.string().optional(),
    /** v0.2 D-AP-21 — request-side dedup key (closes R21: duplicate request_approval on retry). */
    idempotencyKey: z.string().min(1).optional(),
    /** v0.2 D-AP-8 — explicit transport discriminator. Optional only for in-flight
     *  pre-v0.2 rows; ALWAYS set by new code paths (KvApprovalRepository / PgApprovalRepository). */
    backend: ApprovalBackendSchema.optional(),
    /** NDB-0 (approval consolidation) — the approver the requester NAMED on an
     *  agent-raised judgment gate (adhoc / agent.hire / workflow.activate). Promoted
     *  from the legacy KV writer-extension into the canonical record so the
     *  named-approver-or-Oracle resolution authority survives the KV→PG drain.
     *  A UX/routing hint AND the peer-resolve authority input — but NEVER a floor
     *  override: money/destructive stays human-only regardless (evaluatePeerResolve). */
    intendedApproverPrincipalId: z.string().min(1).optional(),
    /** v0.2 D-AP-7 — hire decoration (when this approval gates a request_agent).
     *  Surface for HireApprovalDecorator (β2) so the canonical record carries the
     *  hire-flow join without a separate fetch. Optional; absent on non-hire rows. */
    hire: z
      .object({
        role: z.string().min(1),
        expertise: z.array(z.string()),
        hireId: z.string().optional(),
      })
      .strict()
      .optional(),
    audit: z.array(ApprovalAuditEntrySchema),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

/**
 * v0.2 canonical name for `ApprovalRecord` per REDESIGN §4.2. Same shape — kept as
 * the spec's preferred identifier. New code SHOULD prefer `Approval`; existing
 * consumers reading `ApprovalRecord` continue to work (same type alias).
 */
export const ApprovalSchema = ApprovalRecordSchema;
export type Approval = ApprovalRecord;

// ── Approval create-input — the subset callers pass to ApprovalRepository.create
// (REDESIGN §4.3). Server-supplied fields (status='pending', createdAt, audit
// seeded with `requested`, optional id default) are EXCLUDED so the repo owns
// invariants. `expiresAt` is REQUIRED — callers compute via `approvalExpiry()`.
export const ApprovalCreateInputSchema = z
  .object({
    /** Optional client-supplied id; repo defaults to `a-<uuid>`. */
    id: z.string().min(1).optional(),
    workspaceId: z.string().min(1),
    requesterId: z.string().min(1),
    action: TypedActionSchema,
    riskCategory: RiskCategorySchema,
    gateLevel: RecordedGateLevelSchema,
    evidence: ApprovalEvidenceSchema,
    channelId: z.string().optional(),
    threadId: z.string().optional(),
    messageId: z.string().optional(),
    expiresAt: z.string().datetime({ offset: true }),
    idempotencyKey: z.string().min(1).optional(),
    backend: ApprovalBackendSchema.optional(),
    /** NDB-0 — named approver on an agent-raised judgment gate (see ApprovalRecordSchema). */
    intendedApproverPrincipalId: z.string().min(1).optional(),
    /** next-UX P2 (goal spine) — the goal the raising turn served (action_approval.goal_id,
     *  mig 207). Context-stamped on the MCP path (asTools); advisory correlation, never authz. */
    goalId: z.string().uuid().optional(),
    /** v0.2 — hire decoration on create (e.g. request_agent / β2 HireApprovalDecorator). */
    hire: z
      .object({
        role: z.string().min(1),
        expertise: z.array(z.string()),
        hireId: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ApprovalCreateInput = z.infer<typeof ApprovalCreateInputSchema>;

// ── Transition event — REDESIGN §4.4 D-AP-10 ───────────────────────────────────
// One canonical NATS payload published on every state transition, on subject
// `t.<ws>.agents.approval.transition`. Replaces the asymmetric `agents.approval.resolved`
// (which only fired on resolve, and only from the agent-side path). The legacy
// subject is fan-out aliased from this one for the Phase γ→η window.
export const ApprovalTransitionEventSchema = z
  .object({
    approvalId: z.string().min(1),
    workspaceId: z.string().min(1),
    /** Source state. `null` means initial creation (`init` → `pending`). */
    from: ApprovalStatusSchema.nullable(),
    to: ApprovalStatusSchema,
    at: z.string().datetime({ offset: true }),
    /** Principal id that caused the transition (agent | human | 'system'). */
    by: z.string().min(1),
    /** Free-text rationale (deny reason, cancel reason, failure detail). */
    reason: z.string().optional(),
    /** Populated when the transition is `* → executed`. */
    result: z.unknown().optional(),
    /** Populated when the transition is `* → failed`. */
    failureDetail: z.string().optional(),
    /** Hire-decoration: minimal hire state surface for the hire-aware UI. */
    hire: z
      .object({
        state: z.string().min(1),
        role: z.string().optional(),
        agentId: z.string().optional(),
        runtimeSessionId: z.string().optional(),
        errorMessage: z.string().optional(),
      })
      .strict()
      .optional(),
    /** Which backend produced the event (operator-debug only; not load-bearing). */
    backend: ApprovalBackendSchema,
  })
  .strict();
export type ApprovalTransitionEvent = z.infer<typeof ApprovalTransitionEventSchema>;

// ── Gate decision — the output of evaluateGate() ──────────────────────────────
export type GateDecision =
  | { effect: 'allow' } // free, or a human acting → execute now, no record
  | { effect: 'review'; riskCategory: RiskCategory } // execute now + log a revocable record
  | { effect: 'hold'; riskCategory: RiskCategory; gateLevel: 'approval' } // pause; execute on approve
  | { effect: 'deny'; code: string; reason: string }; // human-only attempted by an agent

// ── Gate context — everything the policy reads, fetched by the caller ─────────
export interface GateContext {
  workspaceId: string;
  /** Channel the action was invoked from — the approval card + wake route here. */
  channelId?: string;
  /** The workspace's AutonomyDial posture (workspace.workspace_autonomy). */
  autonomy?: AutonomyPosture;
  /** Monetary amount, when known (money-category refinement; reserved). */
  amount?: number;
}

/** The principal facet the gate needs — the discriminated identity (D8). */
export interface GatePrincipal {
  type: 'human' | 'agent';
  id: string;
}
