// 🟡 INFRASTRUCTURE — P3: durable, confirmable, CACHED thread comprehensions (mig 236). One row per
// (workspace, thread); the UNIQUE key is both the upsert target and the cache key. RLS-fenced — every
// statement rides the request's `app.current_workspace` GUC. A re-read NEVER resets a confirmed row.

import type { Logger } from 'winston';
import type { Database } from '@nomik/platform';
import type { ComprehensionStore, StoredComprehension } from '../application/ComprehendNeedsYou';
import type { ThreadComprehension } from '../domain/comprehension';

export class PostgresComprehensionStore implements ComprehensionStore {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  async getMany(threadIds: string[]): Promise<Map<string, StoredComprehension>> {
    const out = new Map<string, StoredComprehension>();
    if (!threadIds.length) return out;
    const r = await this.db.query<{ thread_id: string; comprehension: ThreadComprehension; status: StoredComprehension['status'] }>(
      `SELECT thread_id, comprehension, status FROM workspace.context_comprehension WHERE thread_id = ANY($1)`,
      [threadIds],
    );
    for (const row of r.rows) out.set(row.thread_id, { comprehension: row.comprehension, status: row.status });
    return out;
  }

  async upsert(input: { threadId: string; counterpartEmail?: string; comprehension: ThreadComprehension; model?: string }): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_comprehension (workspace_id, thread_id, counterpart_email, comprehension, status, model)
       VALUES ((SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid, $1, $2, $3::jsonb, 'proposed', $4)
       ON CONFLICT (workspace_id, thread_id)
       DO UPDATE SET comprehension = EXCLUDED.comprehension, counterpart_email = EXCLUDED.counterpart_email,
                     model = EXCLUDED.model, updated_at = now()`, // status preserved: a confirmed row stays confirmed
      [input.threadId, input.counterpartEmail ?? null, JSON.stringify(input.comprehension), input.model ?? null],
    );
  }
}
