// 🔵 APPLICATION LAYER — B4 Context Genesis: the standing daily-sweep scheduler (05c CM4).
//
// In-process tick (every minute). Past the off-peak hour it discovers the workspaces with a connected
// Google account, claims one daily run per (workspace_id, ymd) via INSERT … ON CONFLICT DO NOTHING (the
// distributed lock — no Redis, no leader election), and runs the daily context sweep: re-discover →
// diff → persist born/grows/supersedes/decays + surface dormant subscriptions. Mirrors DigestScheduler.
//
// Env-guarded: needs SUPERUSER_DATABASE_URL for the discovery query (the app role is NOSUPERUSER
// NOBYPASSRLS, so a no-context query returns 0 rows); the per-workspace claim + sweep run inside
// db.runInWorkspace so FORCE-RLS is fully respected.

import type { Logger } from 'winston';
import { withSuperuserClient, type Database } from '@nomik/platform';
import { liveEnv } from '../../../infrastructure/config/environment';
import { PostgresContextRepository } from '../infrastructure/PostgresContextRepository';
import { DeepSeekContextNamer } from '../infrastructure/DeepSeekContextNamer';
import { discoverFreshContexts } from '../infrastructure/GmailDailyDiscovery';
import { DailyContextSweep } from './DailyContextSweep';
import type { AuditLogService } from '../../audit/AuditLogService';

const SWEEP_HOUR_UTC = 4; // off-peak; the daily delta is gentle, not a blocking re-scan
const TICK_MS = 60_000;

export class DailyContextSweepScheduler {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private readonly repo: PostgresContextRepository;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly audit?: AuditLogService,
  ) {
    this.repo = new PostgresContextRepository(db, logger);
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  // Only workspaces with an ACTIVE Google binding are sweepable (superuser bypasses RLS for discovery).
  private async discoverWorkspaceIds(): Promise<string[]> {
    const r = await withSuperuserClient((c) =>
      c.query<{ workspace_id: string }>(
        `SELECT DISTINCT workspace_id FROM workspace.connector_binding
          WHERE kind = 'google_workspace' AND status = 'active'`,
      ),
    );
    return r === null ? [] : r.rows.map((x) => x.workspace_id);
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    const now = new Date();
    if (now.getUTCHours() < SWEEP_HOUR_UTC) return;
    if (!liveEnv.superuserDatabaseUrl()) {
      this.logger.debug?.('context.daily_sweep: skip tick — SUPERUSER_DATABASE_URL not set (FORCEd RLS hides discovery)');
      return;
    }
    this.ticking = true;
    try {
      const today = this.ymd(now);
      const nowMs = now.getTime();
      for (const workspaceId of await this.discoverWorkspaceIds()) {
        if (!(await this.tryClaim(workspaceId, today))) continue; // another instance got there first today
        try {
          await this.db.runInWorkspace({ workspaceId }, async () => {
            const { fresh, senders } = await discoverFreshContexts(this.db, workspaceId, this.logger);
            const ownerPrincipalId = await this.ownerOf(workspaceId);
            const result = await new DailyContextSweep(this.repo, this.audit, this.logger, DeepSeekContextNamer.fromEnv(this.logger)).run(workspaceId, fresh, senders, { ownerPrincipalId, now: nowMs });
            await this.recordCounts(workspaceId, today, result.counts);
          });
        } catch (e) {
          // Claim stays — best-effort, no daily retry. Tomorrow's tick takes over.
          this.logger.warn?.('context.daily_sweep: failed', { workspaceId, error: e instanceof Error ? e.message : e });
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async tryClaim(workspaceId: string, today: string): Promise<boolean> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ workspace_id: string }>(
        `INSERT INTO workspace.context_sweep_run (workspace_id, ymd)
         VALUES ($1, $2::date)
         ON CONFLICT (workspace_id, ymd) DO NOTHING
         RETURNING workspace_id`,
        [workspaceId, today],
      );
      return r.rowCount === 1;
    });
  }

  private async ownerOf(workspaceId: string): Promise<string | null> {
    try {
      const r = await this.db.query<{ owner_id: string | null }>(
        `SELECT owner_id FROM workspace.workspaces WHERE id = current_setting('app.current_workspace', true)::uuid`,
      );
      return r.rows[0]?.owner_id ?? null;
    } catch { return null; }
  }

  private async recordCounts(workspaceId: string, today: string, counts: { born: number; grown: number; superseded: number; decayed: number }): Promise<void> {
    await this.db.query(
      `UPDATE workspace.context_sweep_run SET born = $3, grown = $4, superseded = $5, decayed = $6
        WHERE workspace_id = $1 AND ymd = $2::date`,
      [workspaceId, today, counts.born, counts.grown, counts.superseded, counts.decayed],
    );
  }
}
