// 🟡 INFRASTRUCTURE LAYER — ACTION-APPROVAL-GATE.md P1: the approval lifecycle repo.
//
// Backs workspace.action_approval (migration 128). Every query runs on the
// workspaceContext-scoped connection (FORCE RLS), so a cross-tenant id is
// structurally invisible — the caller MUST be inside db.runInWorkspace(...).
//
// The repo owns the lifecycle invariants the gate depends on:
//   - create()      → a pending record with a `requested` audit entry.
//   - resolve()     → flips pending → approved|denied IDEMPOTENTLY (a second
//                     resolve is a no-op that returns changed:false), appends
//                     the decision audit entry, stamps approver + decidedAt.
//   - markExecuted/markFailed → the post-approval terminal states (the platform
//                     executes the held action server-side; D-AG-5).
//   - expireDue()   → sweeps pending rows past expires_at → expired (no infinite
//                     waiting). Bulk, RLS-scoped to the bound workspace.

import { randomUUID } from 'crypto';
import type { Database } from '@nomik/platform';
import type {
  Approval,
  ApprovalAuditEntry,
  ApprovalBackend,
  ApprovalCreateInput,
  ApprovalRecord,
  ApprovalRepository,
  ApprovalStatus,
  RecordedGateLevel,
  RiskCategory,
  TypedAction,
} from '@nomik/platform';

/**
 * v0.2 — `NewApprovalInput` is now an alias for the platform-canonical
 * `ApprovalCreateInput`. Existing callers keep working unchanged (both names
 * resolve to the same shape); new callers SHOULD prefer `ApprovalCreateInput`
 * via the platform import.
 */
export type NewApprovalInput = ApprovalCreateInput;

interface ApprovalDbRow {
  id: string;
  workspace_id: string;
  requester_id: string;
  action: TypedAction;
  risk_category: RiskCategory;
  gate_level: RecordedGateLevel;
  evidence: ApprovalRecord['evidence'];
  channel_id: string | null;
  status: ApprovalStatus;
  approver_id: string | null;
  decided_at: Date | string | null;
  expires_at: Date | string;
  result: unknown;
  audit: ApprovalAuditEntry[];
  created_at: Date | string;
  // v0.2 — migration 157 columns. All NULL on pre-v0.2 rows.
  thread_id: string | null;
  message_id: string | null;
  idempotency_key: string | null;
  backend: ApprovalBackend | null;
  // NDB-0 — migration 205. Named approver on agent-raised judgment gates; NULL on connector gates.
  intended_approver_principal_id: string | null;
  // NDB-0 — migration 205. Hire decoration ({role, expertise, hireId?}) on agent.hire gates.
  hire: { role: string; expertise: string[]; hireId?: string } | null;
  carrying_out_started_at: Date | string | null;
  executed_at: Date | string | null;
  failed_at: Date | string | null;
  expired_at: Date | string | null;
  cancelled_at: Date | string | null;
  cancel_reason: string | null;
  failure_detail: string | null;
}

const iso = (v: Date | string | null | undefined): string | undefined => {
  if (v == null) return undefined;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
};

function toRecord(r: ApprovalDbRow): ApprovalRecord {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    requesterId: r.requester_id,
    action: r.action,
    riskCategory: r.risk_category,
    gateLevel: r.gate_level,
    evidence: r.evidence,
    ...(r.channel_id ? { channelId: r.channel_id } : {}),
    ...(r.thread_id ? { threadId: r.thread_id } : {}),
    ...(r.message_id ? { messageId: r.message_id } : {}),
    status: r.status,
    ...(r.approver_id ? { approverId: r.approver_id } : {}),
    ...(iso(r.decided_at) ? { decidedAt: iso(r.decided_at) } : {}),
    ...(iso(r.carrying_out_started_at) ? { carryingOutStartedAt: iso(r.carrying_out_started_at) } : {}),
    ...(iso(r.executed_at) ? { executedAt: iso(r.executed_at) } : {}),
    ...(iso(r.failed_at) ? { failedAt: iso(r.failed_at) } : {}),
    ...(iso(r.expired_at) ? { expiredAt: iso(r.expired_at) } : {}),
    ...(iso(r.cancelled_at) ? { cancelledAt: iso(r.cancelled_at) } : {}),
    ...(r.cancel_reason ? { cancelReason: r.cancel_reason } : {}),
    expiresAt: iso(r.expires_at)!,
    ...(r.result !== null && r.result !== undefined ? { result: r.result } : {}),
    ...(r.failure_detail ? { failureDetail: r.failure_detail } : {}),
    ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key } : {}),
    ...(r.backend ? { backend: r.backend } : {}),
    ...(r.intended_approver_principal_id ? { intendedApproverPrincipalId: r.intended_approver_principal_id } : {}),
    ...(r.hire ? { hire: r.hire } : {}),
    audit: Array.isArray(r.audit) ? r.audit : [],
    createdAt: iso(r.created_at)!,
  };
}

const SELECT_COLS = `id, workspace_id, requester_id, action, risk_category, gate_level,
  evidence, channel_id, thread_id, message_id, status, approver_id, decided_at,
  carrying_out_started_at, executed_at, failed_at, expired_at, cancelled_at,
  cancel_reason, expires_at, result, failure_detail, idempotency_key, backend,
  intended_approver_principal_id, hire, audit, created_at`;

export class ActionApprovalRepository implements ApprovalRepository {
  constructor(private readonly db: Database) {}

  /** v0.2 D-AP-9 — canonical interface name (alias to existing `getById`). */
  get(id: string): Promise<ApprovalRecord | null> {
    return this.getById(id);
  }

  async create(input: NewApprovalInput): Promise<ApprovalRecord> {
    // R21 / D-AP-21 — idempotency-key dedup. Migration 157's partial unique
    // index makes a duplicate INSERT structurally impossible while a prior row
    // is still in-flight or terminal-success; this read-then-return short-
    // circuits the INSERT so the caller gets the EXISTING record back rather
    // than a 23505 unique_violation. The WHERE matches the partial-index
    // predicate exactly so the planner uses the index. Same RLS scope as the
    // INSERT below — cross-tenant collisions are structurally invisible.
    if (input.idempotencyKey) {
      // Primary: match on idempotency_key (the partial unique index handles
      // race conditions structurally).
      const existing = await this.db.query<ApprovalDbRow>(
        `SELECT ${SELECT_COLS}
           FROM workspace.action_approval
          WHERE workspace_id = $1
            AND idempotency_key = $2
            AND status NOT IN ('expired','cancelled','denied')
          LIMIT 1`,
        [input.workspaceId, input.idempotencyKey],
      );
      if (existing.rows[0]) return toRecord(existing.rows[0]);

      // Fallback: pre-existing rows (created before auto-idempotency landed)
      // have idempotency_key=NULL. Match by content tuple
      // (requester + connectorKind + actionName + input) so a re-dispatch
      // still collapses onto the prior executed/in-flight row instead of
      // queueing a fresh approval. Scoped tight: same requester, exact
      // connectorKind + actionName + input JSONB, not-terminal-negative,
      // ordered by most recent so a fresh executed row wins over an older
      // stale pending one. We BACKFILL the idempotency_key on the matched
      // row so subsequent dispatches go through the fast indexed path above.
      const fallback = await this.db.query<ApprovalDbRow>(
        `SELECT ${SELECT_COLS}
           FROM workspace.action_approval
          WHERE workspace_id = $1
            AND requester_id = $2
            AND idempotency_key IS NULL
            AND status NOT IN ('expired','cancelled','denied')
            AND action->>'kind' = 'connector.action'
            AND action->>'connectorKind' = $3
            AND action->>'actionName' = $4
            AND action->'input' = $5::jsonb
          ORDER BY created_at DESC
          LIMIT 1`,
        [
          input.workspaceId,
          input.requesterId,
          input.action.kind === 'connector.action' ? input.action.connectorKind : '',
          input.action.kind === 'connector.action' ? input.action.actionName : '',
          JSON.stringify(input.action.kind === 'connector.action' ? input.action.input : null),
        ],
      );
      if (fallback.rows[0]) {
        // Best-effort backfill so the next dispatch hits the indexed path.
        // A failure here just means the next dispatch falls back through this
        // branch again — acceptable.
        await this.db.query(
          `UPDATE workspace.action_approval
              SET idempotency_key = $1
            WHERE id = $2 AND idempotency_key IS NULL`,
          [input.idempotencyKey, fallback.rows[0].id],
        ).catch(() => { /* best-effort backfill */ });
        return toRecord(fallback.rows[0]);
      }
    }

    const id = input.id ?? `a-${randomUUID()}`;
    const requestedAt = new Date().toISOString();
    const audit: ApprovalAuditEntry[] = [
      { at: requestedAt, event: 'requested', by: input.requesterId },
    ];
    const r = await this.db.query<ApprovalDbRow>(
      `INSERT INTO workspace.action_approval
         (id, workspace_id, requester_id, action, risk_category, gate_level,
          evidence, channel_id, thread_id, message_id, status, expires_at,
          idempotency_key, backend, intended_approver_principal_id, hire, audit, goal_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9, $10,
               'pending', $11, $12, $13, $14, $15::jsonb, $16::jsonb, $17)
       RETURNING ${SELECT_COLS}`,
      [
        id,
        input.workspaceId,
        input.requesterId,
        JSON.stringify(input.action),
        input.riskCategory,
        input.gateLevel,
        JSON.stringify(input.evidence),
        input.channelId ?? null,
        input.threadId ?? null,
        input.messageId ?? null,
        input.expiresAt,
        input.idempotencyKey ?? null,
        input.backend ?? null,
        input.intendedApproverPrincipalId ?? null,
        input.hire ? JSON.stringify(input.hire) : null,
        JSON.stringify(audit),
        // next-UX P2 (goal spine) — the raising turn's goal (NULL = unattributed; soft-FK mig 207).
        input.goalId ?? null,
      ],
    );
    return toRecord(r.rows[0]);
  }

  /** Persist the decision-log record for a 'review'-tier action (the `data`
   *  category: PII/CRM/doc read-export under human-on-the-loop). Review = execute
   *  + LOG, so unlike create() this lands the row DIRECTLY terminal
   *  (executed | failed) with gate_level='review' — no pending card, no approval
   *  wait. The operator decision-log surfaces it and the immutable audit answers
   *  "which data-touching actions ran, by whom, with what outcome" (the GDPR
   *  data-access trail). Best-effort: callers fire-and-forget; a failed log must
   *  never block or fail the action it records. */
  async logReview(input: {
    workspaceId: string;
    requesterId: string;
    action: TypedAction;
    riskCategory: RiskCategory;
    evidence: { summary: string; preview?: unknown };
    result?: unknown;
    failureDetail?: string;
  }): Promise<void> {
    const ok = input.failureDetail == null;
    const status = ok ? 'executed' : 'failed';
    const audit = [
      { at: new Date().toISOString(), event: status, by: 'system', detail: 'review-tier auto-execute (data category)' },
    ];
    await this.db.query(
      `INSERT INTO workspace.action_approval
         (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
          status, expires_at, backend, audit, executed_at, failed_at, result, failure_detail)
       VALUES ('a-' || gen_random_uuid(), $1, $2, $3::jsonb, $4, 'review', $5::jsonb,
               -- terminal on insert (no decision wait) so expires_at is moot, but
               -- the column is NOT NULL — stamp now() to satisfy the constraint.
               $6, now(), 'pg', $7::jsonb,
               CASE WHEN $6 = 'executed' THEN now() ELSE NULL END,
               CASE WHEN $6 = 'failed'   THEN now() ELSE NULL END,
               $8::jsonb, $9)`,
      [
        input.workspaceId,
        input.requesterId,
        JSON.stringify(input.action),
        input.riskCategory,
        JSON.stringify(input.evidence),
        status,
        JSON.stringify(audit),
        JSON.stringify(input.result ?? null),
        input.failureDetail ?? null,
      ],
    );
  }

  async getById(id: string): Promise<ApprovalRecord | null> {
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS} FROM workspace.action_approval WHERE id = $1`,
      [id],
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  async listPending(opts?: {
    requesterId?: string;
    approverId?: string;
    limit?: number;
  }): Promise<ApprovalRecord[]> {
    const where: string[] = [`status = 'pending'`];
    const params: unknown[] = [];
    if (opts?.requesterId) {
      params.push(opts.requesterId);
      where.push(`requester_id = $${params.length}`);
    }
    if (opts?.approverId) {
      params.push(opts.approverId);
      where.push(`approver_id = $${params.length}`);
    }
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 500);
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_approval
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC
        LIMIT ${limit}`,
      params,
    );
    return r.rows.map(toRecord);
  }

  /**
   * The decision log (ACTION-APPROVAL-GATE.md P5 + REDESIGN v0.2 D-AP-18):
   * query approvals by status / requester / since for the Art.14 / NIST audit
   * surface AND the operator's unified ApprovalsView. Each record carries its
   * full `audit` trail (requested/decided/executed/cancelled + by-whom +
   * when), so this IS the queryable decisions ledger. RLS-scoped to the bound
   * workspace.
   *
   * v0.2 — `statuses` renamed to `status` to match the canonical
   * ApprovalRepository.list signature. The OLD positional shape `{statuses}`
   * is no longer accepted; callers must migrate.
   */
  async list(opts: {
    status?: ApprovalStatus[];
    requesterId?: string;
    limit?: number;
    since?: Date;
  } = {}): Promise<ApprovalRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status && opts.status.length > 0) {
      params.push(opts.status);
      where.push(`status = ANY($${params.length})`);
    }
    if (opts.requesterId) {
      params.push(opts.requesterId);
      where.push(`requester_id = $${params.length}`);
    }
    if (opts.since) {
      params.push(opts.since.toISOString());
      where.push(`created_at >= $${params.length}`);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_approval
         ${whereSql}
        ORDER BY created_at DESC
        LIMIT ${limit}`,
      params,
    );
    return r.rows.map(toRecord);
  }

  /** The REVIEW-tier decision log — the terminal records logReview() lands for
   *  `data`-category connector actions (PII/CRM/doc reads + exports that ran
   *  under human-on-the-loop). This is the read side of the GDPR data-access
   *  trail: which agent touched what data, when, with what outcome. Filtered to
   *  gate_level='review' (so it never mixes with pending approval cards or other
   *  gate levels). `requesterId` scopes to one agent (the self-scope rule applies
   *  it for agent callers); omit for the operator's full-workspace view. Newest
   *  first, bounded. */
  async listReviewRecords(opts: {
    workspaceId: string;
    requesterId?: string;
    limit?: number;
    /** Keyset page cursor — return only records strictly OLDER than this one. */
    cursor?: { createdAt: string; id: string };
  }): Promise<ApprovalRecord[]> {
    // Explicit workspace_id filter (belt + the RLS policy) — this is sensitive
    // GDPR data-access data, so we don't lean on RLS alone for tenant isolation.
    const params: unknown[] = [opts.workspaceId];
    const where = [`gate_level = 'review'`, `workspace_id = $1`];
    if (opts.requesterId) {
      params.push(opts.requesterId);
      where.push(`requester_id = $${params.length}`);
    }
    if (opts.cursor) {
      // Keyset (seek) pagination: the page after the cursor is every row that
      // sorts strictly after it under (created_at DESC, id DESC) — i.e. the row
      // value (created_at, id) is LESS THAN the cursor's. Stable + index-friendly
      // (no OFFSET drift as new records land at the head).
      params.push(opts.cursor.createdAt);
      const c = params.length;
      params.push(opts.cursor.id);
      const i = params.length;
      // NB: id is a TEXT column ('a-…' prefixed), not uuid — compare as text.
      where.push(`(created_at, id) < ($${c}::timestamptz, $${i}::text)`);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_approval
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}`,
      params,
    );
    return r.rows.map(toRecord);
  }

  /**
   * Flip a pending approval to approved|denied. Idempotent: a record that is no
   * longer pending is left untouched and returned with `changed:false`, so a
   * double-click / replayed NATS resolve can't decide twice. Appends the
   * decision audit entry atomically.
   */
  async resolve(
    id: string,
    decision: 'approve' | 'deny',
    approverId: string,
    reason?: string,
  ): Promise<{ record: ApprovalRecord | null; changed: boolean }> {
    const nextStatus: ApprovalStatus = decision === 'approve' ? 'approved' : 'denied';
    const entry: ApprovalAuditEntry = {
      at: new Date().toISOString(),
      event: decision === 'approve' ? 'approved' : 'denied',
      by: approverId,
      ...(reason ? { detail: reason } : {}),
    };
    const r = await this.db.query<ApprovalDbRow>(
      `UPDATE workspace.action_approval
          SET status = $2,
              approver_id = $3,
              decided_at = now(),
              audit = audit || $4::jsonb
        WHERE id = $1 AND status = 'pending'
        RETURNING ${SELECT_COLS}`,
      [id, nextStatus, approverId, JSON.stringify(entry)],
    );
    if (r.rows[0]) return { record: toRecord(r.rows[0]), changed: true };
    // Already decided / expired / gone — return the current row without mutating.
    return { record: await this.getById(id), changed: false };
  }

  /**
   * Requester retracts a pending approval (REDESIGN v0.2 D-AP-11 / approval_cancel).
   * Allowed ONLY while status='pending'. Defense-in-depth: the WHERE filter
   * pins the requester_id so an attacker who learns an approval id can't
   * cancel another agent's approval. Idempotent: replays return changed:false.
   */
  async cancel(
    id: string,
    requesterId: string,
    reason?: string,
  ): Promise<{ record: ApprovalRecord | null; changed: boolean }> {
    const at = new Date().toISOString();
    const entry: ApprovalAuditEntry = {
      at,
      event: 'cancelled',
      by: requesterId,
      ...(reason ? { detail: reason } : {}),
    };
    const r = await this.db.query<ApprovalDbRow>(
      `UPDATE workspace.action_approval
          SET status = 'cancelled',
              cancelled_at = now(),
              cancel_reason = $3,
              audit = audit || $4::jsonb
        WHERE id = $1
          AND status = 'pending'
          AND requester_id = $2
        RETURNING ${SELECT_COLS}`,
      [id, requesterId, reason ?? null, JSON.stringify(entry)],
    );
    if (r.rows[0]) return { record: toRecord(r.rows[0]), changed: true };
    return { record: await this.getById(id), changed: false };
  }

  /**
   * Approved → carrying-out (REDESIGN v0.2 D-AP-7). Called by the platform
   * executor right before invoking the held action so the operator UI can
   * render the running spinner via the transition event (Phase γ).
   */
  async markCarryingOut(id: string): Promise<ApprovalRecord | null> {
    const at = new Date().toISOString();
    const entry: ApprovalAuditEntry = { at, event: 'carrying-out', by: 'system' };
    const r = await this.db.query<ApprovalDbRow>(
      `UPDATE workspace.action_approval
          SET status = 'carrying-out',
              carrying_out_started_at = now(),
              audit = audit || $2::jsonb
        WHERE id = $1 AND status = 'approved'
        RETURNING ${SELECT_COLS}`,
      [id, JSON.stringify(entry)],
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  /**
   * Terminal: `carrying-out` → `executed`. Tightened in v0.3.1 (audit showed
   * no production caller went straight from approved — every executor flips
   * carrying-out first so the operator UI's spinner renders from dispatch
   * start). The WHERE clause pins status='carrying-out' so a row that's
   * already terminal (or still approved) returns null and the caller
   * short-circuits.
   */
  async markExecuted(id: string, result: unknown): Promise<ApprovalRecord | null> {
    const entry: ApprovalAuditEntry = { at: new Date().toISOString(), event: 'executed', by: 'system' };
    const r = await this.db.query<ApprovalDbRow>(
      `UPDATE workspace.action_approval
          SET status = 'executed',
              executed_at = now(),
              result = $2::jsonb,
              audit = audit || $3::jsonb
        WHERE id = $1 AND status = 'carrying-out'
        RETURNING ${SELECT_COLS}`,
      [id, JSON.stringify(result ?? null), JSON.stringify(entry)],
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  /** Terminal: `carrying-out` (normal execute-failure) OR `approved`
   *  (stuck-recovery — D-AP-22) → `failed`. The StuckApprovalReconciler
   *  calls this on rows stuck in approved because the executor never started;
   *  the spec explicitly forbids auto-retry, so marking failed is the only
   *  legitimate transition from stuck-approved. */
  async markFailed(id: string, detail: string): Promise<ApprovalRecord | null> {
    const at = new Date().toISOString();
    const entry: ApprovalAuditEntry = { at, event: 'failed', by: 'system', detail };
    const r = await this.db.query<ApprovalDbRow>(
      `UPDATE workspace.action_approval
          SET status = 'failed',
              failed_at = now(),
              failure_detail = $2,
              audit = audit || $3::jsonb
        WHERE id = $1 AND status IN ('approved', 'carrying-out')
        RETURNING ${SELECT_COLS}`,
      [id, detail, JSON.stringify(entry)],
    );
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }

  /**
   * Sweep pending rows past their expiry → expired. Returns the ids that
   * flipped (Phase γ publishes one typed `approval_expired` envelope per id).
   * REDESIGN v0.2: signature changed from `Promise<number>` to `Promise<string[]>`
   * to match the ApprovalRepository interface.
   */
  async expireDue(now: Date = new Date()): Promise<string[]> {
    const at = now.toISOString();
    const entry: ApprovalAuditEntry = { at, event: 'expired', by: 'system' };
    const r = await this.db.query<{ id: string }>(
      `UPDATE workspace.action_approval
          SET status = 'expired',
              expired_at = now(),
              audit = audit || $2::jsonb
        WHERE status = 'pending' AND expires_at <= $1
        RETURNING id`,
      [at, JSON.stringify(entry)],
    );
    return r.rows.map((row) => row.id);
  }

  /**
   * Reconciler hook — REDESIGN v0.2 §8 R19 (Phase θ). `carrying-out` rows
   * older than `olderThan` are stuck (execution exceeded the typical window;
   * platform crashed mid-dispatch). Phase θ's StuckApprovalReconciler marks
   * them `failed` with `'carry-out exceeded 30min; operator review required'`
   * and raises an operator notification.
   */
  async listStuckCarryingOut(olderThan: Date): Promise<ApprovalRecord[]> {
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_approval
        WHERE status = 'carrying-out'
          AND action->>'kind' = 'connector.action'
          AND carrying_out_started_at IS NOT NULL
          AND carrying_out_started_at <= $1
        ORDER BY carrying_out_started_at ASC`,
      [olderThan.toISOString()],
    );
    return r.rows.map(toRecord);
  }

  /**
   * Reconciler hook — REDESIGN v0.2 §8 R14 + R18 (Phase θ). `approved` rows
   * that never transitioned to `carrying-out` (service crashed between PG
   * resolve flip and platform-execute, OR markExecuted PG write failed after
   * dispatch succeeded). Phase θ marks them `failed` with D-AP-22
   * "verify externally; result unknown" detail.
   *
   * SCOPED to `connector.action` — the ONLY kind the platform server-executes
   * (D-AG-5 / D-AP-1), so "approved but never carried out" is a stuck state only
   * for those. agent.hire / workflow.activate / adhoc are resolved-then-executed
   * by their OWN downstream (runtime-api's hire flow, WorkflowRunner, the agent),
   * which is asynchronous — `approved` is their NORMAL resting state, not a crash.
   * Reaping them mislabels a healthy in-flight hire as "execution failed" (the
   * spurious ⚠️ the operator saw ~5min after a hire).
   */
  async listStuckApproved(olderThan: Date): Promise<ApprovalRecord[]> {
    const r = await this.db.query<ApprovalDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_approval
        WHERE status = 'approved'
          AND action->>'kind' = 'connector.action'
          AND decided_at IS NOT NULL
          AND decided_at <= $1
        ORDER BY decided_at ASC`,
      [olderThan.toISOString()],
    );
    return r.rows.map(toRecord);
  }
}

