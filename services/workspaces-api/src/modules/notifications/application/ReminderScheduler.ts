// 🟢 APPLICATION LAYER — WS8 reminder/snooze wake scheduler (NOTIFICATION-ENGINE §8).
//
// The Google-Calendar "remind me at T" primitive. Snooze sets status='snoozed' +
// snoozed_until; previously the row only re-surfaced when the client happened to
// re-poll. This in-process minute tick wakes them server-side: it discovers (via
// the bootstrap superuser, RLS-bypassing — same pattern as DigestScheduler) only the
// workspaces that actually have a due-snoozed row, then asks the module to flip them
// back to unread + RE-DELIVER (push + in-app). The flip is an atomic UPDATE...
// RETURNING, so across a multi-instance deploy exactly one tick wakes each row.
//
// Env-guarded: no SUPERUSER_DATABASE_URL ⇒ skip with a log line (FORCE RLS hides the
// cross-workspace discovery from the app role). The discovery query is a single
// indexed-ish scan returning only workspaces with work to do — not every workspace.

import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import type { NotificationsModule } from './NotificationsModule';
import { liveEnv } from '../../../infrastructure/config/environment';

const TICK_MS = 60_000;

export class ReminderScheduler {
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly db: Database,
    private readonly mod: NotificationsModule,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // Don't keep the event loop alive (tests) / don't tick against a closing pool
    // during the graceful-shutdown drain window. Matches the unref'd sibling sweepers.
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
      this.logger.debug?.('reminder: skip tick — SUPERUSER_DATABASE_URL not set (FORCEd RLS hides cross-workspace discovery)');
      return;
    }
    const r = await withSuperuserClient((c) =>
      c.query<{ workspace_id: string }>(
        `SELECT DISTINCT n.workspace_id
           FROM workspace.notification n
           JOIN workspace.workspaces w ON w.id = n.workspace_id
          WHERE n.status = 'snoozed'
            AND n.snoozed_until IS NOT NULL
            AND n.snoozed_until <= now()
            AND w.is_archived IS NOT TRUE`,
      ),
    );
    if (r === null) return;
    for (const { workspace_id } of r.rows) {
      try {
        const { woken } = await this.mod.redeliverDueSnoozed(workspace_id);
        if (woken > 0) this.logger.info?.('reminder: woke snoozed notifications', { workspaceId: workspace_id, woken });
      } catch (e) {
        this.logger.warn?.('reminder: redeliver failed', {
          workspaceId: workspace_id,
          error: e instanceof Error ? e.message : e,
        });
      }
    }
  }
}
