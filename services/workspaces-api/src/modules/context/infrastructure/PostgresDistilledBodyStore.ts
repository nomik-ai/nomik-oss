// 🟠 INFRASTRUCTURE — the distilled-content cache (mig 241, FORCE-RLS). Read-once, reuse-everywhere: the
// distilled signal of a high-value thread, owner-only + expirable. Honors §7.2 — distilled (not raw),
// scoped, TTL'd; the caller never caches a sensitive body. All reads/writes ride the workspace GUC.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { DistilledBodyStore } from '../application/ComprehendMailbox';

const DEFAULT_TTL_MS = 30 * 86_400_000; // 30 days — a scoped cache, never a permanent warehouse

export class PostgresDistilledBodyStore implements DistilledBodyStore {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  /** The cached distilled text for a message (null if absent or expired). */
  async get(messageId: string): Promise<string | null> {
    const r = await this.db.query<{ distilled: string }>(
      `SELECT distilled FROM workspace.context_distilled_body
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid
          AND message_id = $1 AND expires_at > now()`,
      [messageId],
    );
    return r.rows[0]?.distilled ?? null;
  }

  /** Cache (or refresh) a message's distilled text with a TTL. Empty text is never stored. */
  async put(messageId: string, distilled: string, ttlMs = DEFAULT_TTL_MS): Promise<void> {
    if (!distilled) return;
    await this.db.query(
      `INSERT INTO workspace.context_distilled_body (workspace_id, message_id, distilled, expires_at)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, now() + ($3::bigint * interval '1 millisecond'))
       ON CONFLICT (workspace_id, message_id) DO UPDATE SET distilled = EXCLUDED.distilled, expires_at = EXCLUDED.expires_at`,
      [messageId, distilled, ttlMs],
    );
  }

  /** Purge cached bodies (the whole workspace's, or specific messages) — the §7.2 purge-on-revoke hook. */
  async purge(messageIds?: string[]): Promise<number> {
    const r = messageIds && messageIds.length
      ? await this.db.query(`DELETE FROM workspace.context_distilled_body WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND message_id = ANY($1)`, [messageIds])
      : await this.db.query(`DELETE FROM workspace.context_distilled_body WHERE workspace_id = current_setting('app.current_workspace', true)::uuid`);
    return r.rowCount ?? 0;
  }
}
