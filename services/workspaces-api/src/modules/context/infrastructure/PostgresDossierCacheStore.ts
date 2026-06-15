// 🟠 INFRASTRUCTURE — the dossier narrative cache (mig 243, FORCE-RLS). One row per (workspace, context),
// keyed by a fact SIGNATURE: a re-open with unchanged facts is a DB read (no model call); the moment the
// engagement moves the signature changes and the next open re-synthesizes. Owner-scoped via the workspace GUC.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { DossierCache } from '../application/BuildDossier';
import type { DossierSynthesis } from '../application/DossierSynthesizer';

export class PostgresDossierCacheStore implements DossierCache {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  /** The cached narrative for a context — only if its fact signature still matches (else a stale miss). */
  async get(contextId: string, signature: string): Promise<DossierSynthesis | null> {
    const r = await this.db.query<{ where_it_stands: string; next_move: string }>(
      `SELECT where_it_stands, next_move FROM workspace.context_dossier
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid
          AND context_id = $1 AND signature = $2`,
      [contextId, signature],
    );
    return r.rows[0] ? { whereItStands: r.rows[0].where_it_stands, nextMove: r.rows[0].next_move } : null;
  }

  /** Cache (or refresh) a context's narrative at the current fact signature. */
  async put(contextId: string, signature: string, s: DossierSynthesis): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_dossier (workspace_id, context_id, signature, where_it_stands, next_move)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3, $4)
       ON CONFLICT (workspace_id, context_id)
         DO UPDATE SET signature = EXCLUDED.signature, where_it_stands = EXCLUDED.where_it_stands,
                       next_move = EXCLUDED.next_move, created_at = now()`,
      [contextId, signature, s.whereItStands, s.nextMove],
    );
  }
}
