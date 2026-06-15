// 🟡 INFRASTRUCTURE LAYER - D4 + D14 autonomy dial persistence.
//
// One row per workspace; reads/writes execute under the workspace's FORCEd RLS
// context (workspaceContext middleware binds app.current_workspace before the
// repo runs). The active workspace IS the target — a cross-tenant query is
// structurally impossible.
//
// Vocab is intentionally identical to apps/workspace-web/src/features/autonomy/types.ts
// so the wire shape is the SAME on both sides — the controller doesn't re-map.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  AutonomyClass,
  AutonomyLevel,
  AutonomyPosture,
  AutonomyRecord,
  AutonomyRepository
} from '../../domain/repositories/AutonomyRepository';

// Re-export the contract types so existing importers of this module
// (controllers/modules) keep resolving them from their current home.
export type {
  AutonomyClass,
  AutonomyLevel,
  AutonomyPosture,
  AutonomyRecord,
  AutonomyRepository
} from '../../domain/repositories/AutonomyRepository';

// Default posture for a workspace that hasn't set the dial: auto on every class
// EXCEPT money (operator default 2026-06-05). A fresh workspace runs hands-off by
// default to cut approval-fatigue (the gate only relaxes an axis at `auto`):
//   - releases / outbound / data → auto: the agent acts and notifies after,
//     rather than holding a card on the high-volume classes.
//   - money → suggest, and it is ALSO hard-floored in policy.ts (AUTONOMY_FLOOR)
//     so it ALWAYS holds regardless of this value — spend stays a human decision
//     (or an explicit signed mandate).
//   - code → maps to the `destructive` risk category, which is ALSO floored in
//     policy.ts; `auto` here is cosmetic — merges/schema/infra edits still hold.
//     (access grants / org changes have no dial axis and are likewise gated.)
//   - routine → no policy axis; free regardless.
// Matches DEFAULT_AUTONOMY in apps/workspace-web/.../autonomy/types.ts so the
// dial UI and the gate agree on what an un-set workspace does.
export const DEFAULT_AUTONOMY: AutonomyPosture = {
  money: 'suggest',
  releases: 'auto',
  outbound: 'auto',
  code: 'auto',
  data: 'auto',
  routine: 'auto'
};

/** Fold DEFAULT_AUTONOMY into a stored (possibly partial, possibly missing)
 *  posture. The SINGLE place the default is applied — every read path shares it
 *  (the dial UI via get(), the Action Gate via ConnectorsController) so an
 *  un-set workspace resolves identically and the two can never drift apart. */
export function withAutonomyDefaults(posture?: Partial<AutonomyPosture> | null): AutonomyPosture {
  return { ...DEFAULT_AUTONOMY, ...(posture ?? {}) };
}

export class PostgresAutonomyRepository implements AutonomyRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  // Get the workspace's posture. No row ⇒ no decision yet, return defaults; the
  // controller surfaces this as the "Oracle's starting proposal" the owner can
  // edit (D14 owner-set + Nomik-tuned).
  async get(workspaceId: string): Promise<AutonomyRecord> {
    const r = await this.db.query<{
      posture: AutonomyPosture;
      updated_by_principal_id: string | null;
      updated_at: Date;
    }>(
      `SELECT posture, updated_by_principal_id, updated_at
       FROM workspace.workspace_autonomy WHERE workspace_id = $1`,
      [workspaceId]
    );
    const row = r.rows[0];
    if (!row) {
      return {
        workspaceId,
        posture: withAutonomyDefaults(),
        updatedByPrincipalId: null,
        updatedAt: new Date(0)
      };
    }
    // Defensive merge: any new class added in the future falls back to default
    // until the owner writes again. Old rows missing a key don't 500.
    return {
      workspaceId,
      posture: withAutonomyDefaults(row.posture),
      updatedByPrincipalId: row.updated_by_principal_id,
      updatedAt: row.updated_at
    };
  }

  // Resolved-at-write semantics (mirrors D45 context-prefs): the body is the
  // FULL posture, not a partial merge. Idempotent UPSERT — re-PUTting the same
  // body bumps updated_at + updated_by but is otherwise inert.
  async put(
    workspaceId: string,
    principalId: string,
    posture: AutonomyPosture
  ): Promise<AutonomyRecord> {
    await this.db.query(
      `INSERT INTO workspace.workspace_autonomy
         (workspace_id, posture, updated_by_principal_id, updated_at)
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (workspace_id) DO UPDATE
         SET posture = EXCLUDED.posture,
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = now()`,
      [workspaceId, JSON.stringify(posture), principalId]
    );
    this.logger.info('autonomy posture saved', { workspaceId, principalId });
    return this.get(workspaceId);
  }
}
