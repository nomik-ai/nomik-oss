// 🟢 APPLICATION LAYER - WS8 digest scheduler.
//
// In-process tick (every minute). When the clock hits 08:00 UTC, claims a row
// in workspace.digest_run for each workspace + today; the winning instance
// runs the digest, the rest no-op. INSERT ... ON CONFLICT DO NOTHING is the
// distributed lock — no Redis, no leader-election, no in-memory state that
// dies with the process.
//
// External cron is the fallback path: POST /v1/digests/run hits the same code
// path, so an on-host crontab can trigger if the in-process scheduler ever
// proves too brittle (e.g. multi-instance deploy needing leader-election).
//
// Two configs the scheduler needs:
//   • SUPERUSER_DATABASE_URL — a privileged pg connection that bypasses RLS,
//     used ONLY for the discovery query (`SELECT id FROM workspace.workspaces`).
//     The platform's Database is FORCE-RLS-aware: a no-context query returns 0
//     rows, so the in-app `db` can't see what workspaces exist. The per-
//     workspace claim + digest run still go through
//     `db.runInWorkspace({workspaceId})` for the data composition (full RLS
//     respected). Env-guarded — without it the scheduler skips with a log
//     line (HTTP POST /v1/digests/run still works).
//   • WORKSPACES_API_DIGEST_TOKEN — the bearer the digest poster uses to call
//     runtime-api on behalf of the workspace. Day-1 a service-trust JWT;
//     production should mint a per-workspace user JWT (WS-ISO + WS7).

import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import type { NotificationsModule } from './NotificationsModule';
import { liveEnv } from '../../../infrastructure/config/environment';

const DIGEST_HOUR_UTC = 8;
const TICK_MS = 60_000;

export class DigestScheduler {
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly db: Database,
    private readonly mod: NotificationsModule,
    private readonly logger: Logger
  ) {}

  start(): void {
    if (this.timer) return;
    // Tick immediately + every minute thereafter so a process restart at 08:05
    // still catches today's digest (rather than waiting until 08:00 tomorrow).
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // Don't keep the loop alive / don't tick a closing pool during shutdown drain.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  // Discovers active workspaces via the bootstrap-superuser URL (app role is
  // NOSUPERUSER NOBYPASSRLS — no-context query returns 0 rows). Returns [] when
  // SUPERUSER_DATABASE_URL is unset; the scheduler then silently skips (logged).
  private async discoverWorkspaceIds(): Promise<string[]> {
    const r = await withSuperuserClient((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM workspace.workspaces WHERE is_archived IS NOT TRUE`
      )
    );
    return r === null ? [] : r.rows.map((x) => x.id);
  }

  private async tick(): Promise<void> {
    const now = new Date();
    if (now.getUTCHours() < DIGEST_HOUR_UTC) return;
    const token = liveEnv.workspacesApiDigestToken();
    if (!token) {
      this.logger.debug?.('digest: skip tick — WORKSPACES_API_DIGEST_TOKEN not set');
      return;
    }
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.('digest: skip tick — SUPERUSER_DATABASE_URL not set (FORCEd RLS hides workspace discovery)');
      return;
    }

    const today = this.ymd(now);
    const workspaceIds = await this.discoverWorkspaceIds();
    for (const workspaceId of workspaceIds) {
      const claimed = await this.tryClaim(workspaceId, today);
      if (!claimed) continue; // another instance got there first today
      try {
        const r = await this.mod.runDigest(workspaceId, token);
        await this.recordPostedChannel(workspaceId, today, r.posted.channelId);
        this.logger.info?.('digest: posted', { ...r.data, posted: r.posted.posted });
      } catch (e) {
        // Claim stays — best-effort, no daily retry. Next day takes over.
        this.logger.warn?.('digest: failed', { workspaceId, error: e instanceof Error ? e.message : e });
      }
    }
  }

  // Distributed dedupe via INSERT ON CONFLICT DO NOTHING — exactly one instance
  // ever sees a true return for a given (workspace_id, ymd). Wrapped in
  // runInWorkspace so the FORCEd RLS policy on digest_run admits the INSERT.
  private async tryClaim(workspaceId: string, today: string): Promise<boolean> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ workspace_id: string }>(
        `INSERT INTO workspace.digest_run (workspace_id, ymd)
         VALUES ($1, $2::date)
         ON CONFLICT (workspace_id, ymd) DO NOTHING
         RETURNING workspace_id`,
        [workspaceId, today]
      );
      return r.rowCount === 1;
    });
  }

  // Stamp the channel the digest actually landed in (or null if posting failed).
  // Informational; not in the claim path.
  private async recordPostedChannel(
    workspaceId: string,
    today: string,
    channelId: string | undefined
  ): Promise<void> {
    if (!channelId) return;
    await this.db.runInWorkspace({ workspaceId }, async () => {
      await this.db.query(
        `UPDATE workspace.digest_run
           SET posted_to_channel_id = $3
         WHERE workspace_id = $1 AND ymd = $2::date`,
        [workspaceId, today, channelId]
      );
    });
  }
}
