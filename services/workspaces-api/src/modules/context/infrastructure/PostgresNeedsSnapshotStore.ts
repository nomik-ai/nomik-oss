// 🟠 INFRASTRUCTURE LAYER — the needs-you read-cache (mig 239), one JSONB row per workspace, FORCE-RLS.
// Written at the end of each sweep; read on cockpit/app open for an instant, durable valuable result.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { NeedsSnapshot, NeedsSnapshotStore } from '../application/NeedsSnapshot';

export class PostgresNeedsSnapshotStore implements NeedsSnapshotStore {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  async save(snapshot: NeedsSnapshot): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_needs_snapshot (workspace_id, snapshot)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1::jsonb)
       ON CONFLICT (workspace_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = now()`,
      [JSON.stringify(snapshot)],
    );
  }

  async get(): Promise<NeedsSnapshot | null> {
    const r = await this.db.query<{ snapshot: NeedsSnapshot }>(
      `SELECT snapshot FROM workspace.context_needs_snapshot
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid`);
    return r.rows[0]?.snapshot ?? null;
  }
}
