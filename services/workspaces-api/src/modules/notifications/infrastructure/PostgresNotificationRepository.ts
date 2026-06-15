// 🟡 INFRASTRUCTURE LAYER - WS8 notifications repo.
//
// One row per (workspace_id, user_id, event_ref) — UNIQUE handles dedupe across
// retries and duplicate NATS deliveries (ON CONFLICT DO NOTHING returns rowCount=0
// so callers can distinguish "first delivery" from "already seen"). Inbox queries
// honor RLS via `app.current_workspace` (set by the route's workspaceContext
// middleware OR by the consumer's runInWorkspace wrap when ingesting async).

import { Database } from '@nomik/platform';
import type { NotificationInsert, NotificationPrefs, NotificationRow, NotificationStatus } from '../domain/types';
import type { EventClass, EventPriority } from '@nomik/platform/events';
import type { NotificationRepository } from '../domain/NotificationRepository';

interface NotificationDbRow {
  id: string;
  workspace_id: string;
  user_id: string;
  class: EventClass;
  event_ref: string;
  event_type: string;
  title: string;
  body: string | null;
  priority: NotificationRow['priority'];
  needs_judgment: boolean;
  status: NotificationStatus;
  snoozed_until: string | null;
  created_at: string;
  read_at: string | null;
}

function toRow(r: NotificationDbRow): NotificationRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    userId: r.user_id,
    class: r.class,
    eventRef: r.event_ref,
    eventType: r.event_type,
    title: r.title,
    body: r.body,
    priority: r.priority,
    needsJudgment: r.needs_judgment,
    status: r.status,
    snoozedUntil: r.snoozed_until,
    createdAt: r.created_at,
    readAt: r.read_at,
  };
}

interface PrefsDbRow {
  workspace_id: string;
  user_id: string;
  per_class: Record<string, string>;
  channels: string[];
  quiet_hours: { start: string; end: string; tz: string } | null;
  digest_cadence: string;
  updated_at: string;
}

function toPrefs(r: PrefsDbRow): NotificationPrefs {
  return {
    workspaceId: r.workspace_id,
    userId: r.user_id,
    perClass: r.per_class as NotificationPrefs['perClass'],
    channels: r.channels as NotificationPrefs['channels'],
    quietHours: r.quiet_hours,
    digestCadence: r.digest_cadence as NotificationPrefs['digestCadence'],
    updatedAt: r.updated_at,
  };
}

export class PostgresNotificationRepository implements NotificationRepository {
  constructor(private readonly db: Database) {}

  /** GDPR right-to-erasure — destroy every notification row for a user across ALL
   *  workspaces. notification carries free-text title/body PII (migration 054); erase
   *  must delete it. Runs on a CALLER-SUPPLIED superuser client (BYPASSRLS) so it can
   *  span workspaces in one transaction with the connector-credential erase. Cross-
   *  workspace by design → keyed by user_id (the cross-workspace identity), not
   *  workspace_id. notification_pref (preferences, not PII) is deliberately out of
   *  scope — see SECURITY-FIXES.md Ticket 1. Idempotent. */
  static async deleteAllForUserWithClient(
    client: { query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }> },
    userId: string,
  ): Promise<number> {
    const r = await client.query(`DELETE FROM workspace.notification WHERE user_id = $1`, [userId]);
    return r.rowCount ?? 0;
  }

  // Dedupe-aware insert. Returns the row if NEW, null if ON CONFLICT skipped it.
  // Caller is responsible for setting the workspace RLS context (the route stack
  // does; async consumers wrap in db.runInWorkspace).
  async insert(n: NotificationInsert): Promise<NotificationRow | null> {
    const r = await this.db.query<NotificationDbRow>(
      `INSERT INTO workspace.notification
         (workspace_id, user_id, class, event_ref, event_type, title, body, priority, needs_judgment)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (workspace_id, user_id, event_ref) DO NOTHING
       RETURNING *`,
      [n.workspaceId, n.userId, n.class, n.eventRef, n.eventType, n.title, n.body ?? null, n.priority, n.needsJudgment]
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  // Inbox query — newest first; optionally filter to unread only.
  async list(userId: string, opts: { unread?: boolean; limit?: number } = {}): Promise<NotificationRow[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const params: unknown[] = [userId, limit];
    let where = `user_id = $1`;
    if (opts.unread) where += ` AND status = 'unread'`;
    const r = await this.db.query<NotificationDbRow>(
      `SELECT * FROM workspace.notification
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $2`,
      params
    );
    return r.rows.map(toRow);
  }

  async setStatus(id: string, userId: string, status: NotificationStatus, snoozedUntil?: string): Promise<NotificationRow | null> {
    const r = await this.db.query<NotificationDbRow>(
      `UPDATE workspace.notification
         SET status = $1,
             snoozed_until = $2,
             read_at = CASE WHEN $1 = 'read' THEN COALESCE(read_at, now()) ELSE read_at END
       WHERE id = $3 AND user_id = $4
       RETURNING *`,
      [status, snoozedUntil ?? null, id, userId]
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  async flipDueSnoozedToUnread(): Promise<NotificationRow[]> {
    // Reminder wake: a snoozed row whose snoozed_until has passed becomes unread
    // again (badge re-lights, panel re-surfaces) and the caller re-delivers it.
    // Atomic flip = exactly-once across scheduler instances. Clears snoozed_until +
    // read_at so it reads as a fresh unread.
    const r = await this.db.query<NotificationDbRow>(
      `UPDATE workspace.notification
         SET status = 'unread', snoozed_until = NULL, read_at = NULL
       WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= now()
       RETURNING *`
    );
    return r.rows.map(toRow);
  }

  // Returns the user's prefs row, or a default-shaped object if none exists.
  async getPrefs(workspaceId: string, userId: string): Promise<NotificationPrefs> {
    const r = await this.db.query<PrefsDbRow>(
      `SELECT * FROM workspace.notification_pref WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, userId]
    );
    if (r.rows[0]) return toPrefs(r.rows[0]);
    return {
      workspaceId,
      userId,
      perClass: {},
      channels: ['inapp'],
      quietHours: null,
      digestCadence: 'daily-8am',
      updatedAt: new Date().toISOString(),
    };
  }

  async upsertPrefs(p: NotificationPrefs): Promise<NotificationPrefs> {
    const r = await this.db.query<PrefsDbRow>(
      `INSERT INTO workspace.notification_pref
         (workspace_id, user_id, per_class, channels, quiet_hours, digest_cadence, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (workspace_id, user_id) DO UPDATE
         SET per_class = EXCLUDED.per_class,
             channels = EXCLUDED.channels,
             quiet_hours = EXCLUDED.quiet_hours,
             digest_cadence = EXCLUDED.digest_cadence,
             updated_at = now()
       RETURNING *`,
      [
        p.workspaceId,
        p.userId,
        JSON.stringify(p.perClass),
        JSON.stringify(p.channels),
        p.quietHours ? JSON.stringify(p.quietHours) : null,
        p.digestCadence,
      ]
    );
    return toPrefs(r.rows[0]);
  }

  // Resolves the fan-out target for one (workspace, event-class, priority).
  //   Per-class mute: per_class[class]='none' opts a user out (default 'inapp').
  //   Quiet hours:    skip users whose current time-in-tz is within their window
  //                   UNLESS priority is high/critical (spec §82 — hard blocker
  //                   or cap hit overrides). Wrap-around windows (e.g.
  //                   22:00-07:00) are supported via the CASE in the time check.
  // Filtering at the DB keeps the module loop O(deliveries), not O(members).
  async listFanoutTargets(
    workspaceId: string,
    eventClass: EventClass,
    priority: EventPriority
  ): Promise<string[]> {
    const r = await this.db.query<{ user_id: string }>(
      `SELECT p.user_id
       FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       LEFT JOIN workspace.notification_pref np
         ON np.workspace_id = m.workspace_id AND np.user_id = p.user_id
       WHERE m.workspace_id = $1
         AND p.type = 'human'
         AND p.user_id IS NOT NULL
         AND COALESCE(np.per_class->>$2, 'inapp') <> 'none'
         AND (
           np.quiet_hours IS NULL
           OR $3 IN ('high', 'critical')
           OR NOT (
             CASE
               WHEN (np.quiet_hours->>'start')::time <= (np.quiet_hours->>'end')::time
                 THEN (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      BETWEEN (np.quiet_hours->>'start')::time
                          AND (np.quiet_hours->>'end')::time
               ELSE (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      >= (np.quiet_hours->>'start')::time
                 OR  (now() AT TIME ZONE (np.quiet_hours->>'tz'))::time
                      <  (np.quiet_hours->>'end')::time
             END
           )
         )`,
      [workspaceId, eventClass, priority]
    );
    return r.rows.map((x) => x.user_id);
  }
}
