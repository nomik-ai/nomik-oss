// 🟢 APPLICATION LAYER — WS-WORKFLOWS schedule-trigger executor (GAP-1).
//
// Closes the gap where {trigger_kind:'schedule', cron} workflows were persisted
// but nothing ever fired them. In-process tick (every minute), modelled on
// DigestScheduler:
//   • superuser workspace discovery — the app role is NOSUPERUSER NOBYPASSRLS,
//     so a no-context `SELECT` over workspace.workspaces returns 0 rows; the
//     bootstrap-superuser URL is used ONLY for discovery. Per-workspace work
//     goes through db.runInWorkspace (full RLS).
//   • atomic claim WITHOUT a lock table — each schedule workflow carries
//     next_run_at; a tick advances it to the next cron occurrence via a
//     conditional UPDATE (next_run_at IS NOT DISTINCT FROM the observed value),
//     so exactly one instance/overlapping-tick wins and a run fires once.
//   • NULL next_run_at = uninitialized → scheduled forward WITHOUT firing
//     (never replay missed past occurrences on boot).
//
// Firing reuses the existing entry point WorkflowRunner.createAndStartRun — no
// new NATS subject, no change to the execution engine; the durable dispatch
// queue + crash-recovery already there cover the run itself.
//
// Env-guarded: skips (with a debug log) when SUPERUSER_DATABASE_URL is unset or
// the runner isn't started (NATS_OPERATOR_SEED absent). The workflow HTTP
// surface keeps working either way.

import { Cron } from 'croner';
import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import type { WorkflowRunner } from '../infrastructure/WorkflowRunner';
import { liveEnv } from '../../../infrastructure/config/environment';

const TICK_MS = 60_000;

interface DueRow {
  id: string;
  trigger_config: { cron?: string; timezone?: string } | null;
  next_run_at: string | null;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class WorkflowScheduler {
  private timer?: ReturnType<typeof setInterval>;
  /** Re-entrancy guard — a tick that runs long (many workspaces × due-wait sweep)
   *  must not overlap the next interval, or two sweeps could race to re-dispatch
   *  the same parked run. (Downstream is idempotent via activeRuns + status
   *  re-check, but skipping the overlap is cheaper + cleaner.) */
  private ticking = false;

  constructor(
    private readonly db: Database,
    private readonly getRunner: () => WorkflowRunner | null,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.timer) return;
    // Immediate tick + every minute — a restart mid-minute still catches due
    // schedules promptly rather than waiting a full interval.
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async discoverWorkspaceIds(): Promise<string[]> {
    const r = await withSuperuserClient((c) =>
      c.query<{ id: string }>(`SELECT id FROM workspace.workspaces WHERE is_archived IS NOT TRUE`),
    );
    return r === null ? [] : r.rows.map((x) => x.id);
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;          // skip if the previous tick is still running
    const runner = this.getRunner();
    if (!runner) {
      this.logger.debug?.('workflow-scheduler: skip tick — runner not started (NATS_OPERATOR_SEED unset)');
      return;
    }
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.('workflow-scheduler: skip tick — SUPERUSER_DATABASE_URL not set (FORCEd RLS hides workspace discovery)');
      return;
    }

    this.ticking = true;
    try {
    let workspaceIds: string[];
    try {
      workspaceIds = await this.discoverWorkspaceIds();
    } catch (e) {
      this.logger.warn?.('workflow-scheduler: discovery failed', { error: errMsg(e) });
      return;
    }

    for (const workspaceId of workspaceIds) {
      try {
        await this.tickWorkspace(workspaceId, runner);
      } catch (e) {
        this.logger.warn?.('workflow-scheduler: workspace tick failed', { workspaceId, error: errMsg(e) });
      }
      // Durable-wait sweep (gap F): re-dispatch runs parked on a long wait whose
      // wake_at has passed. Same minute-tick + superuser-discovery substrate as
      // schedule firing; independent try so a wait-sweep error can't skip the
      // next workspace's schedule tick.
      try {
        await runner.resumeDueWaits(workspaceId);
      } catch (e) {
        this.logger.warn?.('workflow-scheduler: due-wait sweep failed', { workspaceId, error: errMsg(e) });
      }
    }
    } finally {
      this.ticking = false;
    }
  }

  private async tickWorkspace(workspaceId: string, runner: WorkflowRunner): Promise<void> {
    const due = await this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<DueRow>(
        `SELECT id, trigger_config, next_run_at
           FROM workspace.workflow
          WHERE trigger_kind = 'schedule' AND archived_at IS NULL
            AND approved_version IS NOT NULL
            AND (next_run_at IS NULL OR next_run_at <= now())`,
      );
      return r.rows;
    });
    for (const row of due) {
      await this.fireIfDue(workspaceId, row, runner);
    }
  }

  private async fireIfDue(workspaceId: string, row: DueRow, runner: WorkflowRunner): Promise<void> {
    const cronExpr = row.trigger_config?.cron;
    if (!cronExpr) return; // schedule trigger with no cron — nothing to fire

    let nextRun: Date | null;
    try {
      nextRun = new Cron(cronExpr, { timezone: row.trigger_config?.timezone || 'UTC' }).nextRun();
    } catch (e) {
      // lintSpec rejects bad crons at author time; this is defense-in-depth for
      // any row that predates the check. Don't thrash — just skip it.
      this.logger.warn?.('workflow-scheduler: invalid cron — skipping', {
        workspaceId, workflowId: row.id, cron: cronExpr, error: errMsg(e),
      });
      return;
    }
    if (!nextRun) return; // cron with no future occurrence

    const isInit = row.next_run_at === null;

    // Atomic claim — advance next_run_at to the next occurrence. Race-safe
    // WITHOUT depending on exact observed-timestamp equality: a timestamptz
    // (microsecond) does not round-trip through a JS Date (millisecond), so an
    // `IS NOT DISTINCT FROM $observed` claim silently never matches. Instead the
    // WHERE re-asserts the claimable state and the row-lock serializes ticks:
    //   • init  → claim the NULL → scheduled transition (don't fire).
    //   • due   → claim while still due (next_run_at <= now()); the winner
    //             advances it to the future so a concurrent tick/instance gets 0.
    const claimed = await this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ id: string }>(
        isInit
          ? `UPDATE workspace.workflow SET next_run_at = $2 WHERE id = $1 AND next_run_at IS NULL RETURNING id`
          : `UPDATE workspace.workflow SET next_run_at = $2 WHERE id = $1 AND next_run_at <= now() RETURNING id`,
        [row.id, nextRun!.toISOString()],
      );
      return r.rowCount === 1;
    });
    if (!claimed) return;

    // First sight — initialized forward, don't fire (never replay past occurrences).
    if (isInit) {
      this.logger.debug?.('workflow-scheduler: initialized', {
        workspaceId, workflowId: row.id, nextRun: nextRun.toISOString(),
      });
      return;
    }

    // No-overlap policy: if a prior run of THIS workflow is still in flight, skip
    // this occurrence rather than piling on a second concurrent run. A tight cron
    // (`* * * * *` is allowed — lintSpec only checks parseability) whose run routinely
    // exceeds 60s (e.g. an agent_task) would otherwise accumulate overlapping runs,
    // each consuming a dispatch slot. next_run_at is ALREADY advanced above, so the
    // schedule keeps ticking — we just drop this one occurrence (logged, not silent).
    const hasLiveRun = await this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ one: number }>(
        `SELECT 1 AS one FROM workspace.workflow_run
          WHERE workflow_id = $1 AND status IN ('pending','running','gated','waiting')
          LIMIT 1`,
        [row.id],
      );
      return r.rows.length > 0;
    });
    if (hasLiveRun) {
      this.logger.info?.('workflow-scheduler: skipped occurrence — prior run still in flight', {
        workspaceId, workflowId: row.id, nextRun: nextRun.toISOString(),
      });
      return;
    }

    try {
      const { runId } = await runner.createAndStartRun({
        workspaceId,
        workflowId: row.id,
        triggerSource: `schedule:${cronExpr}`,
        triggerPayload: { firedAt: new Date().toISOString(), scheduledFor: row.next_run_at },
      });
      this.logger.info?.('workflow-scheduler: fired', {
        workspaceId, workflowId: row.id, runId, nextRun: nextRun.toISOString(),
      });
    } catch (e) {
      // next_run_at is already advanced, so we won't retry THIS occurrence (no
      // thundering herd on a broken workflow); the next occurrence fires normally.
      this.logger.warn?.('workflow-scheduler: fire failed', {
        workspaceId, workflowId: row.id, error: errMsg(e),
      });
    }
  }
}
