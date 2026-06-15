// 🟢 DOMAIN INTERFACE — APPROVAL-FLOW-REDESIGN v0.2 §4.3 D-AP-9.
//
// One repository contract, two implementations:
//   - KvApprovalRepository  (services/runtime-api) — live-signal subset on
//                            JetStream KV (AGENT_APPROVALS bucket).
//   - PgApprovalRepository  (services/workspaces-api — extends today's
//                            ActionApprovalRepository) — durable truth on
//                            workspace.action_approval + RLS audit trail.
//
// HireApprovalDecorator wraps either implementation; on markCarryingOut it
// invokes HireFlowCoordinator.provision(); on markExecuted it joins the hire
// state. The interface lives in @nomik/platform so both services see the same
// contract without a circular service-to-service dependency.
//
// Race-safety contracts the implementations must honour:
//   - resolve() is FIRST-CLICK-WINS atomic; idempotent on replay (changed:false
//     when status is already terminal). PG uses UPDATE...WHERE status='pending'
//     RETURNING; KV uses CAS via resolveApprovalAtomic (β1).
//   - cancel() is allowed ONLY while status='pending'; same atomic+idempotent
//     contract as resolve().
//   - markCarryingOut/markExecuted/markFailed gate on the prior status (no
//     "already executed" mutates).
//   - listStuckCarryingOut/listStuckApproved are the reconciler hooks
//     (REDESIGN §8 R14/R18/R19/R20 — Phase θ).

import type {
  Approval,
  ApprovalCreateInput,
  ApprovalStatus,
} from '../gate/types';

/**
 * v0.2 D-AP-9 — the unified Approval contract.
 *
 * Both implementations MUST:
 *   1. Be tenant-scoped (PG via FORCE RLS + workspaceContext; KV via
 *      workspace-prefixed keys + per-workspace bucket access).
 *   2. Use atomic transitions (PG: UPDATE...WHERE status=<prior> RETURNING;
 *      KV: CAS via resolveApprovalAtomic). Never read-then-write in app code.
 *   3. Publish `t.<workspaceId>.agents.approval.transition` on every state
 *      change (Phase γ — D-AP-10). Failure to publish is logged but doesn't
 *      block the storage transition.
 *   4. Return Approval records (z.infer<ApprovalSchema>) — wire-compat with the
 *      pre-v0.2 ApprovalRecord shape (alias; same type).
 */
export interface ApprovalRepository {
  /** Insert a fresh `pending` row + seed `requested` audit entry.
   *  When `input.idempotencyKey` is set, the impl MUST dedup against any
   *  prior non-terminal record with the same (workspaceId, idempotencyKey)
   *  pair and return the existing record (R21 fix; D-AP-21 phase α2). */
  create(input: ApprovalCreateInput): Promise<Approval>;

  /** Fetch one by id. Tenant-scoped — cross-workspace ids return null. */
  get(id: string): Promise<Approval | null>;

  /** List approvals still awaiting a decision. Default scope: the bound
   *  workspace. Optional `requesterId` filter is for the agent-side
   *  `approval_list` (D-AP-25 — always self-scoped at the tool layer). */
  listPending(opts?: {
    requesterId?: string;
    approverId?: string;
    limit?: number;
  }): Promise<Approval[]>;

  /** List approvals by arbitrary status set. The operator's ApprovalsView
   *  (D-AP-18) uses status=all + cursor pagination. */
  list(opts?: {
    status?: ApprovalStatus[];
    requesterId?: string;
    limit?: number;
    since?: Date;
  }): Promise<Approval[]>;

  /** First-click-wins atomic transition `pending` → `approved | denied`.
   *  Idempotent: replays return the current record with `changed:false`. */
  resolve(
    id: string,
    decision: 'approve' | 'deny',
    approverId: string,
    reason?: string,
  ): Promise<{ record: Approval | null; changed: boolean }>;

  /** Requester retracts a pending approval (D-AP-11 — `approval_cancel`).
   *  Allowed ONLY while status='pending'; the impl MUST verify `requesterId`
   *  matches the row's requester (NOT just trust the caller). */
  cancel(
    id: string,
    requesterId: string,
    reason?: string,
  ): Promise<{ record: Approval | null; changed: boolean }>;

  /** `approved` → `carrying-out`. Called by the platform executor right
   *  before invoking the held action. Publishes the transition event so the
   *  operator UI can render the running spinner (D-AP-17). */
  markCarryingOut(id: string): Promise<Approval | null>;

  /** Terminal: `carrying-out` → `executed`. The platform executor MUST call
   *  `markCarryingOut` first; an executor that skips it would mean the
   *  operator UI never sees the spinner (silent execution). Returns null if
   *  the row is not in `carrying-out` (already terminal, or someone tried to
   *  short-circuit). Tightened in v0.3.1. */
  markExecuted(id: string, result: unknown): Promise<Approval | null>;

  /** Terminal: `carrying-out` (normal execute-failure) OR `approved`
   *  (D-AP-22 stuck-recovery — `StuckApprovalReconciler` flips
   *  stuck-approved → failed because retry is forbidden) → `failed`. */
  markFailed(id: string, detail: string): Promise<Approval | null>;

  /** Sweep pending rows past `expiresAt` → `expired`. Returns the ids that
   *  flipped (for the typed `approval_expired` envelope publish). */
  expireDue(now?: Date): Promise<string[]>;

  /** Reconciler hook — REDESIGN §8 R19 (Phase θ). `carrying-out` rows older
   *  than `olderThan` are stuck (execution exceeded the typical window). */
  listStuckCarryingOut(olderThan: Date): Promise<Approval[]>;

  /** Reconciler hook — REDESIGN §8 R14 + R18 (Phase θ). `approved` rows
   *  that never transitioned to `carrying-out` (service crashed mid-execute,
   *  markExecuted PG write failed, etc.). Phase θ marks them `failed` with
   *  D-AP-22 "verify externally" detail. */
  listStuckApproved(olderThan: Date): Promise<Approval[]>;
}
