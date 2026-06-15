// 🟡 INFRASTRUCTURE — Tier 4: connector_audit_log retention worker.
//
// Audit log rows accumulate forever — one row per inbound webhook + one per
// test-fire/replay. For a moderately active workspace (10-100 webhooks/day)
// the table grows linearly at the rate of the workspace's integrations.
// Without pruning, the recent-triggers query slows as the partial-unique
// index on (workspace_id, binding_id, provider_event_id) grows, and disk
// keeps climbing.
//
// This module implements a batched DELETE with a sensible default retention
// (90 days, configurable). It's a deliberate trade-off vs. monthly range
// partitioning (which would be O(1) drops): partitioning requires a non-
// trivial table-recreate migration and per-partition index attach. The
// batched delete is fine at v1 traffic levels; the upgrade path to true
// partitioning is documented in the status doc §6.3.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { appEnv } from '../../../infrastructure/config/environment';

const DEFAULT_RETENTION_DAYS = 90;
const BATCH_SIZE = 10_000;
const SAFETY_CAP_BATCHES = 100; // Max 1M rows / run — guards against runaway loops.

/** One-shot prune. Returns the count of rows deleted across all batches.
 *
 *  Batched (LIMIT inside the helper) so each statement holds the audit_log
 *  row locks briefly. Without this, a single large DELETE can block writers
 *  (the receiver) on the table-level lock manager during a big purge.
 *
 *  D50: the prune is system-wide (removes rows across ALL workspaces in one
 *  pass) but the app role is demoted — FORCE RLS with no
 *  `app.current_workspace` GUC means a raw DELETE matches NOTHING (the
 *  pre-D50 fall-through to the bare table grant is gone; this worker was a
 *  silent no-op until migration 202). The batched delete now lives inside
 *  `workspace.prune_connector_audit_log` — a SECURITY DEFINER helper owned
 *  by a BYPASSRLS role (postgres), EXECUTE-granted to the app role only,
 *  taking nothing but (retention_days, batch_limit). Trustable code, no
 *  caller-supplied predicates. */
export async function pruneOldAuditRows(
  db: Database,
  retentionDays: number,
  logger?: Logger,
): Promise<{ deleted: number; batches: number }> {
  let totalDeleted = 0;
  let batches = 0;
  for (let i = 0; i < SAFETY_CAP_BATCHES; i++) {
    const r = await db.query<{ deleted: number }>(
      `SELECT workspace.prune_connector_audit_log($1, $2) AS deleted`,
      [retentionDays, BATCH_SIZE],
    );
    const deleted = r.rows[0]?.deleted ?? 0;
    totalDeleted += deleted;
    batches++;
    if (deleted < BATCH_SIZE) break; // last batch was partial — caught up
  }
  if (totalDeleted > 0) {
    logger?.info?.('connector audit log: pruned old rows', {
      deleted: totalDeleted,
      batches,
      retentionDays,
    });
  }
  return { deleted: totalDeleted, batches };
}

export interface AuditRetentionWorkerOptions {
  /** Override the default 90-day retention. */
  retentionDays?: number;
  /** Override the default 6-hour interval. */
  intervalMs?: number;
}

/** Spawn a background timer that prunes old rows on a cadence. Returns a
 *  stop function (idempotent). Logs every cycle's deletion count when > 0.
 *  Errors are caught + logged — a prune failure never kills the timer. */
export function startAuditRetentionWorker(
  db: Database,
  logger: Logger,
  opts: AuditRetentionWorkerOptions = {},
): () => void {
  const days = opts.retentionDays
    ?? appEnv.connectors.auditRetentionDays ?? DEFAULT_RETENTION_DAYS;
  const interval = opts.intervalMs ?? 6 * 60 * 60 * 1000; // 6h

  // Run once at startup so a restart catches up; then on the interval.
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    try {
      await pruneOldAuditRows(db, days, logger);
    } catch (err: any) {
      logger.warn?.('connector audit log: prune cycle failed', {
        error: err?.message || String(err),
      });
    }
  };
  void run();
  const timer = setInterval(() => { void run(); }, interval);
  // Don't block process shutdown on this timer.
  if (typeof (timer as any).unref === 'function') (timer as any).unref();

  logger.info?.('connector audit log: retention worker started', {
    retentionDays: days,
    intervalHours: Math.round(interval / 3_600_000),
  });

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
