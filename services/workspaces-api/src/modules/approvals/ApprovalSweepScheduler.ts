// 🟢 APPLICATION LAYER — approval-sweep scheduler (APPROVAL-FLOW-REDESIGN Phase θ).
//
// Closes the gap where the repo HAD the recovery primitives but nothing ever ran
// them on a timer:
//   • expireDue()                — pending approvals past expires_at → expired,
//                                  so a stale card can't linger forever.
//   • StuckApprovalReconciler    — approved-but-never-carried-out (≥5min) and
//                                  stuck mid-carry-out (≥30min) → failed, so a
//                                  crash between "approve" and "execute" doesn't
//                                  strand an approval in a non-terminal state.
//
// Modelled on WorkflowScheduler / DigestScheduler:
//   • superuser workspace discovery — the app role is NOSUPERUSER NOBYPASSRLS, so
//     a no-context SELECT over workspace.workspaces returns 0 rows; the bootstrap
//     superuser URL is used ONLY for discovery. Per-workspace work goes through
//     db.runInWorkspace (full RLS).
//   • every transition is an atomic UPDATE…WHERE status guard, so overlapping
//     ticks (or a real markExecuted racing the sweep) can never double-transition
//     a row; the re-entrancy guard just avoids wasted overlapping passes.
//
// Interval is deliberately LONGER than the workflow scheduler's minute tick: that
// one needs minute granularity for cron firing; approval sweeping is a crash-
// recovery + TTL safety net sized to 5min / 30min / 24h thresholds, so a 5-minute
// cadence catches everything promptly at a fraction of the query load.
//
// Env-guarded: skips (debug log) when SUPERUSER_DATABASE_URL is unset — the
// approval HTTP surface keeps working either way.

import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import { ActionApprovalRepository } from './ActionApprovalRepository';
import {
  ActionGrantRepository,
  type ActionGrantRepositoryContract,
  type StaleReservation,
} from './ActionGrantRepository';
import { ApprovalNotifier, type BusPoolLike } from './ApprovalNotifier';
import { RuntimeWakerAssertionClient } from './RuntimeWakerAssertionClient';
import { StuckApprovalReconciler } from './StuckApprovalReconciler';
import { publishReservationStale } from '../connectors/notifySpend';
import { appEnv, liveEnv } from '../../infrastructure/config/environment';

const SWEEP_MS = 5 * 60_000;
// A mandate reservation unconfirmed past this is treated as crash-leaked (well
// past the 30s action timeout + any retry). Env-tunable for slow-provider tenants.
const STALE_RESERVATION_SECS = appEnv.approvals.mandateStaleReservationSecs;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ApprovalSweepScheduler {
  private timer?: ReturnType<typeof setInterval>;
  /** Re-entrancy guard — a long pass (many workspaces) must not overlap the next
   *  interval. Transitions are atomic anyway, so this is purely a cost saver. */
  private ticking = false;
  private readonly repo: ActionApprovalRepository;
  private readonly grants: ActionGrantRepositoryContract;
  private readonly notifier: ApprovalNotifier | null;
  /** Kept for the stale-reservation flag publish (money.reservation_stale) — the
   *  ApprovalNotifier only speaks approval envelopes, so we need raw bus access. */
  private readonly pool: BusPoolLike | null;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    pool?: BusPoolLike | null,
  ) {
    this.pool = pool ?? null;
    this.repo = new ActionApprovalRepository(db);
    this.grants = new ActionGrantRepository(db);
    // Wake the requester when the sweep terminalizes their approval (expired, or
    // crash-recovered → failed) so the agent stops waiting on a decision that
    // will never come. Optional: without a NATS pool the sweep still runs, it
    // just can't publish (dev/CI without a broker).
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7 — give the notifier the cross-service
    // waker-assertion minter so an approval-resolution wake can carry the resolving human's signed
    // assertion (lets the resumed agent use that human's PERSONAL connector). Best-effort.
    const wakerClient = new RuntimeWakerAssertionClient(logger);
    this.notifier = pool
      ? new ApprovalNotifier(pool, logger, (input) => wakerClient.mintAssertion(input))
      : null;
  }

  start(): void {
    if (this.timer) return;
    // Immediate sweep on boot (recover anything stranded by the last shutdown)
    // + every interval thereafter.
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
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

  private async sweep(): Promise<void> {
    if (this.ticking) return;
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.(
        'approval-sweep: skip — SUPERUSER_DATABASE_URL not set (FORCEd RLS hides workspace discovery)',
      );
      return;
    }

    this.ticking = true;
    try {
      let workspaceIds: string[];
      try {
        workspaceIds = await this.discoverWorkspaceIds();
      } catch (e) {
        this.logger.warn?.('approval-sweep: discovery failed', { error: errMsg(e) });
        return;
      }

      for (const workspaceId of workspaceIds) {
        // Expire pending approvals past their TTL.
        try {
          const expired = await this.db.runInWorkspace({ workspaceId }, () => this.repo.expireDue());
          if (expired.length > 0) {
            this.logger.info?.('approval-sweep: expired pending approvals', {
              workspaceId,
              count: expired.length,
            });
            await this.notifyTerminal(workspaceId, expired);
          }
        } catch (e) {
          this.logger.warn?.('approval-sweep: expireDue failed', { workspaceId, error: errMsg(e) });
        }

        // Roll over windowed mandates whose period has elapsed (consumed → 0), so
        // a signed spend authority refreshes its budget each day/week/month.
        try {
          const rolled = await this.db.runInWorkspace({ workspaceId }, () => this.grants.rolloverDueWindows());
          if (rolled.length > 0) {
            this.logger.info?.('approval-sweep: rolled over mandate windows', {
              workspaceId,
              count: rolled.length,
            });
          }
        } catch (e) {
          this.logger.warn?.('approval-sweep: mandate rollover failed', { workspaceId, error: errMsg(e) });
        }

        // Flag crash-leaked mandate reservations: a spend that committed (consumed
        // budget) but whose payment handler never CONFIRMED, past the threshold.
        // We don't auto-reverse (a leak is indistinguishable from a real payment);
        // we surface it ONCE so the operator verifies at the provider. Independent
        // try so a failure can't skip the next workspace.
        try {
          const stale = await this.db.runInWorkspace({ workspaceId }, () =>
            this.grants.flagStaleReservations(STALE_RESERVATION_SECS),
          );
          if (stale.length > 0) {
            this.logger.warn?.('approval-sweep: stale mandate reservations flagged', { workspaceId, count: stale.length });
            await this.flagStale(workspaceId, stale);
          }
        } catch (e) {
          this.logger.warn?.('approval-sweep: stale-reservation flag failed', { workspaceId, error: errMsg(e) });
        }

        // Recover crash-stranded approved / carrying-out rows. Independent try so
        // a reconcile error can't skip the next workspace's expiry sweep.
        try {
          const recovered = await new StuckApprovalReconciler(this.db, workspaceId, this.logger).runOnce();
          await this.notifyTerminal(workspaceId, [
            ...recovered.stuckApprovedRecovered,
            ...recovered.stuckCarryingOutRecovered,
          ]);
        } catch (e) {
          this.logger.warn?.('approval-sweep: stuck reconcile failed', {
            workspaceId,
            error: errMsg(e),
          });
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Publish a money.reservation_stale alert for each flagged reservation so the
   *  operator's inbox surfaces "verify this payment at the provider". Best-effort;
   *  the durable record is the flagged_at stamp (so the row won't re-flag and a
   *  future operator surface can list it). No-op without a bus. */
  private async flagStale(workspaceId: string, stale: StaleReservation[]): Promise<void> {
    if (!this.pool || stale.length === 0) return;
    let bus: { nc: { publish(subject: string, data: Uint8Array): void } } | null = null;
    try {
      bus = await this.pool.getBus(workspaceId);
    } catch {
      return; // bus unavailable — the flagged_at stamp still persisted the finding
    }
    if (!bus?.nc) return;
    const at = new Date().toISOString();
    for (const s of stale) {
      try {
        publishReservationStale(bus, workspaceId, { ...s, reservedAt: s.reservedAt }, at);
      } catch (e) {
        this.logger.warn?.('approval-sweep: stale-reservation publish failed', {
          workspaceId,
          dispatchId: s.dispatchId,
          error: errMsg(e),
        });
      }
    }
  }

  /** Wake the requester for each terminalized approval (expired, or recovered to
   *  failed): fetch the record (RLS-scoped) + publish the typed inbox envelope
   *  (approval_expired / approval_resolved with failureDetail) so the agent stops
   *  waiting. Best-effort + per-id isolated; no-op without a notifier. */
  private async notifyTerminal(workspaceId: string, ids: string[]): Promise<void> {
    if (!this.notifier || ids.length === 0) return;
    for (const id of ids) {
      try {
        const rec = await this.db.runInWorkspace({ workspaceId }, () => this.repo.getById(id));
        if (rec) await this.notifier.notifyResolved(rec);
      } catch (e) {
        this.logger.warn?.('approval-sweep: terminal notify failed', {
          workspaceId,
          approvalId: id,
          error: errMsg(e),
        });
      }
    }
  }
}
