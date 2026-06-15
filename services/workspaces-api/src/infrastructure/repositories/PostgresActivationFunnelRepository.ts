// 🟡 INFRASTRUCTURE LAYER - activation-funnel snapshot (gaps/12 A2).
//
// One round-trip over the live signal tables. RLS: the caller arrives with the
// workspace GUC bound (workspaceContext middleware), so every workspace.* /
// agent.* read scopes by policy; auth.sessions carries no RLS (cross-schema
// read, SELECT-granted to the app role — same posture as the A0 Oracle lookup
// on agent.agents).
//
// Timezone note: auth.sessions.created_at is a NAIVE timestamp written with
// CURRENT_TIMESTAMP under the DB's UTC clock, while workspaces.created_at is
// timestamptz — `AT TIME ZONE 'UTC'` converts the tz-aware side to naive UTC so
// the comparison is apples-to-apples (and the selected MIN converts back).

import { Database } from '@nomik/platform';
import type {
  ActivationFunnel,
  ActivationFunnelRepository,
  ActivationSignal,
} from '../../domain/repositories/ActivationFunnelRepository';

interface FunnelRow {
  workspace_created_at: Date;
  squad_staffed_at: Date | null;
  first_goal_at: Date | null;
  first_value_at: Date | null;
  connector_at: Date | null;
  returned_at: Date | null;
}

function signal(at: Date | null): ActivationSignal {
  return { reached: at !== null, at: at ? at.toISOString() : null };
}

export class PostgresActivationFunnelRepository implements ActivationFunnelRepository {
  constructor(private readonly db: Database) {}

  async snapshot(workspaceId: string): Promise<ActivationFunnel | null> {
    const r = await this.db.query<FunnelRow>(
      `WITH ws AS (
         SELECT id, owner_id, created_at FROM workspace.workspaces WHERE id = $1
       )
       SELECT
         ws.created_at AS workspace_created_at,
         -- ≥1 staffed squad: the Oracle is seeded into EVERY workspace, so the
         -- signal is the first agent BEYOND it (template instantiate / hire).
         (SELECT MIN(a.created_at) FROM agent.agents a
           WHERE a.workspace_id = ws.id AND a.kind <> 'oracle')      AS squad_staffed_at,
         (SELECT MIN(g.created_at) FROM workspace.record g
           WHERE g.workspace_id = ws.id
             AND g.object_type = 'goal')                             AS first_goal_at,
         -- "first value": a task landed done, or a human resolved an approval
         -- toward execution — whichever came first (LEAST ignores NULLs).
         LEAST(
           (SELECT MIN(COALESCE((bt.fields->>'task_updated_at')::timestamptz, bt.updated_at))
              FROM workspace.record bt
             WHERE bt.workspace_id = ws.id AND bt.object_type = 'task' AND bt.status = 'done'),
           (SELECT MIN(aa.decided_at) FROM workspace.action_approval aa
             WHERE aa.workspace_id = ws.id
               AND aa.decided_at IS NOT NULL
               AND aa.status IN ('approved', 'carrying_out', 'executed'))
         )                                                           AS first_value_at,
         (SELECT MIN(cb.created_at) FROM workspace.connector_binding cb
           WHERE cb.workspace_id = ws.id)                            AS connector_at,
         -- Return within 24h: a session FAMILY born after creation (rotations
         -- reuse the family, so this is a genuine re-login) inside the window.
         (SELECT MIN(s.created_at) AT TIME ZONE 'UTC' FROM auth.sessions s
           WHERE s.user_id = ws.owner_id
             AND s.created_at >  (ws.created_at AT TIME ZONE 'UTC')
             AND s.created_at <= (ws.created_at AT TIME ZONE 'UTC') + interval '24 hours'
             AND s.family_id NOT IN (
               SELECT s2.family_id FROM auth.sessions s2
                WHERE s2.user_id = ws.owner_id
                  AND s2.created_at <= (ws.created_at AT TIME ZONE 'UTC')))
                                                                     AS returned_at
       FROM ws`,
      [workspaceId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      workspaceCreatedAt: row.workspace_created_at.toISOString(),
      signals: {
        squadStaffed: signal(row.squad_staffed_at),
        firstGoal: signal(row.first_goal_at),
        firstValue: signal(row.first_value_at),
        connectorBound: signal(row.connector_at),
        returnedWithin24h: signal(row.returned_at),
      },
    };
  }
}
