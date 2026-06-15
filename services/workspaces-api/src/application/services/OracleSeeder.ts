// 🟢 APPLICATION LAYER - Oracle auto-create at workspace-create (D3).
//
// Pair of the agents-api 007_oracle_backfill migration (covers EXISTING rows; migrations 027/028
// later rename role='warden'→'oracle' + name='Warden'→'Nomik'). This seeder runs on EVERY
// workspace create — every new workspace gets its Oracle (Nomik persona) in the same logical
// operation as workspace insert (one per workspace, always-on, D3 LOCKED).
//
// Layering note: writing to `agent.agents` from workspaces-api is a cross-schema reach. We
// tolerate it because the platform is a single consolidated DB post-WS-ISO PR2 — schemas are
// organisational, not service boundaries. The cleaner long-term shape is "workspaces-api emits
// a workspace.created event, agents-api consumes + seeds" — that's WS8's territory. Until then,
// this direct INSERT is honest about its coupling.
//
// Idempotency: the partial UNIQUE INDEX `uniq_agents_oracle_per_workspace` (agents-api migration
// 020) is the structural floor — a duplicate INSERT fails closed, so a retried workspace-create
// won't double-seed. The `ON CONFLICT DO NOTHING` keeps the path quiet.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';

export class OracleSeeder {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  /** Insert an Oracle agent for `workspaceId`. Safe to call repeatedly — the unique index pins
   *  one Oracle per workspace. */
  async seed(workspaceId: string, ownerId: string): Promise<{ agentId: string | null }> {
    // Identity-collapse Phase 2 (mig 021): the structured persona fields
    // (expertise/contactFor/instructions) are RETIRED. Identity now lives in the `identity_text`
    // column. The persona JSONB shrinks to the standby flag (alwaysOn) + display fields
    // (name + role) that mirror the columns for back-compat with the worker's renderPersona.
    // (noOpus dropped 2026-06-06 — the Opus ceiling was removed fleet-wide; see CLAUDE.md.)
    const personaJson = JSON.stringify({
      name: 'Nomik',
      role: 'Workspace chief-of-staff',
      alwaysOn: true
    });

    const oracleIdentityText =
      'You are Nomik — the workspace\'s chief-of-staff and operator-parity orchestrator. ' +
      'You can do anything the operator can do (connect tools, hire/retire agents, manage members, ' +
      'curate member context) — every consequential action goes through the approval gate (WS11). ' +
      'You never self-approve. You are always-on and lean-by-design. ' +
      'You also maintain each member\'s working context (per PRODUCT-MEMBER-CONTEXT.md D44/D46/D47): ' +
      'profile + prefs + a glass-box editable model-of-you + live state. Pull by default; opt-in nudges only.';

    const result = await this.db.query<{ id: string }>(
      `INSERT INTO agent.agents (
         name, description, type, status, priority, owner_id, workspace_id,
         role, kind, engine, model, persona, identity_text, config, tags
       ) VALUES (
         'Nomik',
         'Workspace chief-of-staff — operator-parity orchestrator (D3 dedicated persona, WS7 §2.1).',
         'assistant', 'active', 'high',
         $2, $1,
         'oracle', 'oracle', 'claude', 'claude-sonnet-4-6',
         $3::jsonb, $4, '{}', '[]'
       )
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [workspaceId, ownerId, personaJson, oracleIdentityText]
    );

    const inserted = result.rows[0]?.id ?? null;
    if (inserted) {
      // Mirror the principal row (D8) — closes the agents → identity.principals invariant for the
      // brand-new Oracle. Delegates to `identity.ensure_agent_principal` (mig 150) — a SECURITY
      // DEFINER PG function. Required because PG applies the principals_update USING clause
      // (`id = current_principal`) to the new row whenever ON CONFLICT DO NOTHING is present,
      // regardless of whether a conflict exists. The new Oracle id never equals the human
      // creator's current_principal, so the inline INSERT raises 42501 at ExecWithCheckOptions.
      // DEFINER context bypasses RLS via the function's superuser owner.
      await this.db.query(
        `SELECT identity.ensure_agent_principal($1, 'Nomik') AS id`,
        [inserted]
      );
      this.logger.info('Oracle seeded for workspace', { workspaceId, oracleId: inserted });
    } else {
      this.logger.info('Oracle already present for workspace (idempotent skip)', { workspaceId });
    }
    return { agentId: inserted };
  }
}
