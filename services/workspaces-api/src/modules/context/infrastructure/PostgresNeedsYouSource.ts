// 🟠 INFRASTRUCTURE LAYER — B3 Context Genesis: the needs-you read source.
//
// Reads the persisted thread engagement for the active workspace from the resolved graph. The producer
// contract (fulfilled by B4's sweep→engagement persistence): a `workspace.context_edge` row with
// `predicate = 'engagement'` whose `value` is the JSON-encoded ThreadIntent (structural + semantic axes
// + priority). This is the encapsulated graph SQL layer (the no-raw-graph-access gate allows
// modules/context/infrastructure to read context_edge); the owner reads their OWN engagement, so no
// agent walk-clamp applies. Returns [] until the producer lands. RLS-scoped via the request GUC.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { NeedsYouSource } from '../application/NeedsYou';
import type { ThreadIntent } from '../application/ThreadIntent';

const WS = `(SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid`;

export class PostgresNeedsYouSource implements NeedsYouSource {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async listThreadIntents(): Promise<ThreadIntent[]> {
    const r = await this.db.query<{ value: string | null }>(
      `SELECT value FROM workspace.context_edge
        WHERE workspace_id = ${WS} AND predicate = 'engagement' AND valid_to IS NULL
        ORDER BY updated_at DESC NULLS LAST
        LIMIT 200`,
    );
    const out: ThreadIntent[] = [];
    for (const row of r.rows) {
      if (!row.value) continue;
      try {
        const t = JSON.parse(row.value) as ThreadIntent;
        if (t && typeof t.threadId === 'string' && typeof t.priority === 'number') out.push(t);
      } catch {
        this.logger.debug?.('context.needs_you.malformed_engagement_edge');
      }
    }
    return out;
  }
}
