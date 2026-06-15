// 🔵 APPLICATION — APPROVAL-FLOW-REDESIGN v0.2 Phase θ — stuck-state reconciler.
//
// Closes the long-tail R14/R18/R19/R20 stuck-state classes that the redesign's
// deeper audit surfaced (REDESIGN §8). Two PG sweeps every 5min:
//
//   1. listStuckApproved(olderThan = now - 5min) — rows where the resolve
//      flipped pending→approved but the carry-out never started OR never
//      finished writing back. Caused by R14 (markExecuted PG-write failure
//      after dispatchConnectorAction succeeded) or R18 (service crashed
//      between PG resolve flip and platform-execute). D-AP-22 [LOCKED]:
//      mark failed with the explicit "verify externally" detail and raise
//      an operator notification — NEVER auto-retry (connector handlers MAY
//      be idempotent but the platform doesn't assume; safer to escalate the
//      ambiguity to the human).
//
//   2. listStuckCarryingOut(olderThan = now - 30min) — rows that flipped
//      approved→carrying-out but never reached executed/failed. R19. Mark
//      failed with the "carry-out exceeded 30min" detail.
//
// Boot + every 5min. Per-workspace (RLS-scoped via db.runInWorkspace). The
// scan is non-destructive READ → atomic markFailed (no row that's already
// terminal flips again — the WHERE clause in markFailed pins status IN
// ('approved','carrying-out')).

import type { Database } from '@nomik/platform';
import type { ApprovalRecord } from '@nomik/platform';
import type { Logger } from 'winston';
import { ActionApprovalRepository } from './ActionApprovalRepository';
import { appEnv } from '../../infrastructure/config/environment';

/** Cutoff thresholds — env-overridable for ops tuning (see appEnv.approvals). */
const STUCK_APPROVED_AGE_MS = appEnv.approvals.stuckApprovedAgeMs;
const STUCK_CARRYING_OUT_AGE_MS = appEnv.approvals.stuckCarryingOutAgeMs;

const STUCK_APPROVED_DETAIL =
  'execution attempted before crash; result unknown — please verify externally';
const STUCK_CARRYING_OUT_DETAIL =
  'carry-out exceeded the typical window (30min); operator review required';

export interface ReconcileResult {
  /** Rows flipped from stuck-approved → failed. */
  stuckApprovedRecovered: string[];
  /** Rows flipped from stuck-carrying-out → failed. */
  stuckCarryingOutRecovered: string[];
}

/**
 * Per-workspace stuck-state reconciler. Construct once per workspace (the
 * orchestrator that wires the boot sweeper picks the workspaces it knows
 * about and calls runOnce on each); race-safe because every transition uses
 * the atomic UPDATE...WHERE status IN (...) pattern.
 */
export class StuckApprovalReconciler {
  private readonly repo: ActionApprovalRepository;

  constructor(
    private readonly db: Database,
    private readonly workspaceId: string,
    private readonly logger?: Logger,
    private readonly opts: {
      stuckApprovedAgeMs?: number;
      stuckCarryingOutAgeMs?: number;
      now?: () => Date;
    } = {},
  ) {
    this.repo = new ActionApprovalRepository(db);
  }

  /**
   * One reconciliation pass. Idempotent: a row recovered on this pass will
   * not be touched by the next (status flipped past the WHERE filter).
   * Returns the ids of rows the pass flipped so the boot scheduler can
   * emit operator notifications + telemetry counters.
   */
  async runOnce(): Promise<ReconcileResult> {
    const now = (this.opts.now ?? (() => new Date()))();
    const stuckApprovedCutoff = new Date(
      now.getTime() - (this.opts.stuckApprovedAgeMs ?? STUCK_APPROVED_AGE_MS),
    );
    const stuckCarryingOutCutoff = new Date(
      now.getTime() - (this.opts.stuckCarryingOutAgeMs ?? STUCK_CARRYING_OUT_AGE_MS),
    );

    const stuckApproved = await this.db.runInWorkspace(
      { workspaceId: this.workspaceId },
      () => this.repo.listStuckApproved(stuckApprovedCutoff),
    );
    const stuckCarryingOut = await this.db.runInWorkspace(
      { workspaceId: this.workspaceId },
      () => this.repo.listStuckCarryingOut(stuckCarryingOutCutoff),
    );

    // NOTE (APPROVAL-SOTA ③): listStuckApproved already scopes to
    // `action->>'kind' = 'connector.action'`, so agent.hire / workflow.activate / adhoc
    // never reach this escalation — a stuck hire is owned by the synchronous
    // HireApprovalResolver + the durable HireMaterializer, never failed here.
    const stuckApprovedRecovered = await this.failBatch(
      stuckApproved,
      STUCK_APPROVED_DETAIL,
      'stuck-approved',
    );
    const stuckCarryingOutRecovered = await this.failBatch(
      stuckCarryingOut,
      STUCK_CARRYING_OUT_DETAIL,
      'stuck-carrying-out',
    );

    if (stuckApprovedRecovered.length > 0 || stuckCarryingOutRecovered.length > 0) {
      this.logger?.warn?.('stuck-approval reconciler recovered rows', {
        workspaceId: this.workspaceId,
        stuckApprovedRecovered,
        stuckCarryingOutRecovered,
      });
    }
    return { stuckApprovedRecovered, stuckCarryingOutRecovered };
  }

  /** Helper: flip a batch of stuck rows → failed, tolerating per-row races
   *  (another reconciler or a real markExecuted may flip first; we return
   *  only the ids we actually transitioned). */
  private async failBatch(
    rows: ApprovalRecord[],
    detail: string,
    label: string,
  ): Promise<string[]> {
    const recovered: string[] = [];
    for (const row of rows) {
      try {
        const failed = await this.db.runInWorkspace(
          { workspaceId: this.workspaceId },
          () => this.repo.markFailed(row.id, detail),
        );
        if (failed) recovered.push(row.id);
        // failed === null means the row left the eligible status before our
        // markFailed UPDATE landed (real terminal won the race). Skip silently.
      } catch (err) {
        this.logger?.warn?.('stuck-approval reconciler markFailed threw', {
          workspaceId: this.workspaceId,
          approvalId: row.id,
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return recovered;
  }
}
