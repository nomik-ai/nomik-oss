// 🟢 APPLICATION LAYER — WS8 garbage collection (NOTIFICATION-ENGINE §6).
//
// Two tables grow monotonically without this:
//   • workspace.notification_action_grant — one row per approval-class delivery, per
//     recipient (DeliveryDispatcher mints them). consume() only flips used_at; expiry
//     only gates the WHERE. Migration 252 left the `idx_notif_action_grant_expiry`
//     index FOR a sweeper that was never built — this is it.
//   • workspace.notification — old read/dismissed inbox rows are never pruned (the
//     only DELETE today is the per-user GDPR erase).
//
// Hourly tick, env-guarded on the bootstrap superuser (the demoted app role can't see
// across workspaces / bypass the notification FORCE-RLS). Deletes are conservative
// (grants 7d past expiry; read/dismissed notifications 90d old) so nothing live is
// touched. unref'd — never holds the loop open or ticks a closing pool.

import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import { liveEnv } from '../../../infrastructure/config/environment';

const TICK_MS = 60 * 60 * 1000; // hourly
const GRANT_RETENTION = '7 days';
const NOTIFICATION_RETENTION = '90 days';

export class NotificationGcScheduler {
  private timer?: ReturnType<typeof setInterval>;

  // db is unused today (all GC runs via the superuser client, which bypasses the
  // app role's RLS/cross-workspace fence) but kept for symmetry + future per-ws GC.
  constructor(
    private readonly _db: Database,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.('notification-gc: skip — SUPERUSER_DATABASE_URL not set');
      return;
    }
    try {
      const r = await withSuperuserClient(async (c) => {
        const grants = await c.query(
          `DELETE FROM workspace.notification_action_grant WHERE expires_at < now() - interval '${GRANT_RETENTION}'`,
        );
        const notes = await c.query(
          `DELETE FROM workspace.notification
            WHERE status IN ('read', 'dismissed')
              AND created_at < now() - interval '${NOTIFICATION_RETENTION}'`,
        );
        return { grants: grants.rowCount ?? 0, notes: notes.rowCount ?? 0 };
      });
      if (r && (r.grants > 0 || r.notes > 0)) {
        this.logger.info?.('notification-gc: swept', { actionGrantsDeleted: r.grants, notificationsDeleted: r.notes });
      }
    } catch (e) {
      this.logger.warn?.('notification-gc: sweep failed', { error: e instanceof Error ? e.message : e });
    }
  }
}
