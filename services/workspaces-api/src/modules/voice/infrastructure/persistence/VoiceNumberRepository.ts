// 🟢 INFRASTRUCTURE LAYER — WS5 voice PR1: voice_number persistence.
//
// voice_number reads/writes run inside a workspace-scoped client
// (db.runInWorkspace or an already-bound request context) so FORCEd RLS sees
// app.current_workspace. The one exception is the inbound-webhook resolution
// (resolveInboundRouting + the *InboundRouting writers): they target the
// NON-RLS workspace.voice_inbound_routing index (migration 137 / D-VOICE-31) so
// a bare e164 lookup works with NO workspace context bound — the chicken-and-egg
// the FORCE-RLS voice_number table can't solve on the inbound path.

import type { Database } from '@nomik/platform';
import type { VoiceNumberRepository, VoiceNumberRow } from '../../domain/VoiceNumberRepository';
import { InboundRoutingConflictError } from '../../domain/VoiceNumberRepository';

export { InboundRoutingConflictError } from '../../domain/VoiceNumberRepository';
export type { VoiceNumberRow } from '../../domain/VoiceNumberRepository';

export class PostgresVoiceNumberRepository implements VoiceNumberRepository {
  constructor(private readonly db: Database) {}

  /** INSERT a freshly-provisioned number. Caller must already be in a scoped
   *  context (request workspaceContext, or runInWorkspace). */
  async insert(params: {
    workspaceId: string;
    connectorBindingId: string;
    e164: string;
    label?: string | null;
    defaultAgentId?: string | null;
    provider: string;
    externalId: string;
    outboundTrunkId?: string | null;
  }): Promise<VoiceNumberRow> {
    const r = await this.db.query<VoiceNumberRow>(
      `INSERT INTO workspace.voice_number
         (workspace_id, connector_binding_id, e164, label, default_agent_id,
          provider, external_id, outbound_trunk_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active') RETURNING *`,
      [
        params.workspaceId,
        params.connectorBindingId,
        params.e164,
        params.label ?? null,
        params.defaultAgentId ?? null,
        params.provider,
        params.externalId,
        params.outboundTrunkId ?? null,
      ],
    );
    return r.rows[0];
  }

  async listActive(workspaceId: string): Promise<VoiceNumberRow[]> {
    const r = await this.db.query<VoiceNumberRow>(
      `SELECT * FROM workspace.voice_number
       WHERE workspace_id = $1 AND status = 'active'
       ORDER BY created_at DESC`,
      [workspaceId],
    );
    return r.rows;
  }

  async findById(id: string): Promise<VoiceNumberRow | null> {
    const r = await this.db.query<VoiceNumberRow>(
      `SELECT * FROM workspace.voice_number WHERE id = $1`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  async findOutboundTrunk(id: string): Promise<{ outbound_trunk_id: string | null; e164: string } | null> {
    const r = await this.db.query<{ outbound_trunk_id: string | null; e164: string }>(
      `SELECT outbound_trunk_id, e164 FROM workspace.voice_number
       WHERE id = $1 AND status = 'active'`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  /** PATCH a number's mutable fields (label, default agent). RLS-scoped; the
   *  caller binds the workspace. Returns the updated row, or null if the id is
   *  not visible in this workspace. Only the fields present in `patch` change —
   *  `default_agent_id: null` is a deliberate "clear the agent" (distinct from
   *  "leave it"), so we pass an explicit `clearDefaultAgent` flag. */
  async update(
    id: string,
    patch: { label?: string | null; defaultAgentId?: string | null; clearDefaultAgent?: boolean },
  ): Promise<VoiceNumberRow | null> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    if (patch.label !== undefined) {
      sets.push(`label = $${i++}`);
      vals.push(patch.label);
    }
    if (patch.defaultAgentId !== undefined || patch.clearDefaultAgent) {
      sets.push(`default_agent_id = $${i++}`);
      vals.push(patch.clearDefaultAgent ? null : patch.defaultAgentId ?? null);
    }
    if (sets.length === 0) return this.findById(id);
    vals.push(id);
    const r = await this.db.query<VoiceNumberRow>(
      `UPDATE workspace.voice_number SET ${sets.join(', ')}
       WHERE id = $${i} AND status = 'active' RETURNING *`,
      vals,
    );
    return r.rows[0] ?? null;
  }

  /** Hard-delete a voice_number row by id. Used ONLY to clean up an orphan when the
   *  inbound-routing claim fails after the row was already inserted+committed (V-06
   *  TOCTOU race, non-transactional runInWorkspace mode). The FK from
   *  voice_inbound_routing → voice_number is ON DELETE CASCADE, so any (never-claimed)
   *  routing row goes with it. */
  async hardDeleteById(id: string): Promise<void> {
    await this.db.query(`DELETE FROM workspace.voice_number WHERE id = $1`, [id]);
  }

  async markReleased(id: string): Promise<void> {
    await this.db.query(
      `UPDATE workspace.voice_number SET status = 'released', released_at = NOW()
       WHERE id = $1`,
      [id],
    );
  }

  /** UPSERT the non-RLS inbound routing index (migration 137 / D-VOICE-31) so
   *  the project-level LiveKit webhook can resolve e164 → workspace + default
   *  agent before any workspace context is bound. Writes run under a bound
   *  workspace context (provision flow), but the target table is intentionally
   *  NOT RLS'd — a bare e164 lookup must work context-free.
   *
   *  V-06: the routing-table PK is GLOBAL `e164` while voice_number uniqueness is
   *  per-workspace, so a plain `DO UPDATE SET workspace_id = EXCLUDED.workspace_id`
   *  let workspace B silently REPOINT an e164 that workspace A already owned —
   *  diverting all of A's inbound calls (caller PII + transcripts) to B. The
   *  `DO UPDATE ... WHERE` clause only updates a row OWNED BY THE SAME WORKSPACE;
   *  a foreign-owned e164 updates 0 rows → we throw a conflict (the caller 409s)
   *  instead of stealing it. This is the atomic, TOCTOU-proof guarantee. */
  async upsertInboundRouting(input: {
    e164: string;
    workspaceId: string;
    defaultAgentId?: string | null;
    voiceNumberId: string;
  }): Promise<void> {
    const r = await this.db.query(
      `INSERT INTO workspace.voice_inbound_routing
         (e164, workspace_id, default_agent_id, voice_number_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (e164) DO UPDATE
         SET workspace_id = EXCLUDED.workspace_id,
             default_agent_id = EXCLUDED.default_agent_id,
             voice_number_id = EXCLUDED.voice_number_id
         WHERE voice_inbound_routing.workspace_id = EXCLUDED.workspace_id
       RETURNING e164`,
      [input.e164, input.workspaceId, input.defaultAgentId ?? null, input.voiceNumberId],
    );
    if ((r.rowCount ?? 0) === 0) throw new InboundRoutingConflictError(input.e164);
  }

  /** Sync the routing row's default_agent_id when a number's default agent
   *  changes via PATCH. Keyed by voice_number_id so the e164 need not be known
   *  at the call site. */
  async updateInboundRoutingAgent(voiceNumberId: string, defaultAgentId: string | null): Promise<void> {
    await this.db.query(
      `UPDATE workspace.voice_inbound_routing SET default_agent_id = $2 WHERE voice_number_id = $1`,
      [voiceNumberId, defaultAgentId],
    );
  }

  /** Remove the routing entry on release. Hard number/workspace deletion is
   *  covered by the FK ON DELETE CASCADE; this handles the soft release
   *  (status='released') which leaves the voice_number row intact. */
  async deleteInboundRouting(voiceNumberId: string): Promise<void> {
    await this.db.query(
      `DELETE FROM workspace.voice_inbound_routing WHERE voice_number_id = $1`,
      [voiceNumberId],
    );
  }

  /** Inbound-webhook resolution (D-VOICE-31): map the DIALED e164 to its
   *  workspace + default agent + voice_number id. Reads the NON-RLS routing
   *  index (migration 137), so it runs CONTEXT-FREE — no workspace bound yet
   *  (the e164 IS the discriminator). voice_inbound_routing is now itself RLS-FORCEd
   *  (mig 189 — D50): a raw read under the non-superuser app role returns 0, so this
   *  pre-auth lookup goes through the SECURITY DEFINER resolver — the one audited
   *  bypass — instead of a global SELECT. */
  async resolveInboundRouting(
    e164: string,
  ): Promise<{ workspace_id: string; default_agent_id: string | null; voice_number_id: string } | null> {
    const r = await this.db.query<{
      workspace_id: string;
      default_agent_id: string | null;
      voice_number_id: string;
    }>(
      `SELECT workspace_id, default_agent_id, voice_number_id
         FROM workspace.resolve_voice_routing($1)`,
      [e164],
    );
    return r.rows[0] ?? null;
  }
}
