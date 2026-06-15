// 🟡 INFRASTRUCTURE LAYER — F5/F6 Context Model: ContextGrant persistence.
//
// Stores the context-scoped Mandates the projection reads (F3) + the §10.4-b revoke=quarantine.
// The pure model (attenuateGrant, isGrantEffective, grantWithin) lives in @nomik/platform; this
// layer persists + resolves. All reads/writes ride the request's FORCE-RLS GUC.

import { Database, attenuateGrant, isGrantEffective, type ContextGrant, type GrantDepth, type GrantSensitivity, type ActionCoupling, type GrantScopeKind, type AttenuateRequest, type EgressContext, type EgressSensitivity } from '@nomik/platform';
import type { Logger } from 'winston';

const WS = `current_setting('app.current_workspace', true)::uuid`;
const DEPTH_ORDER: readonly GrantDepth[] = ['coarse', 'entities', 'items', 'facts'];
const SENS_ORDER: readonly GrantSensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];

interface GrantDbRow {
  id: string; from_principal_id: string | null; to_scope_kind: GrantScopeKind; to_scope_id: string;
  parent_grant_id: string | null; context_ids: string[]; depth_ceiling: GrantDepth;
  sensitivity_ceiling: GrantSensitivity; action_coupling: ActionCoupling; expires_at: string | null; revoked: boolean;
}
const COLS = 'id, from_principal_id, to_scope_kind, to_scope_id, parent_grant_id, context_ids, depth_ceiling, sensitivity_ceiling, action_coupling, expires_at, revoked';

export interface CreateGrantInput {
  fromPrincipalId?: string | null;
  toScope: { kind: GrantScopeKind; id: string };
  contexts: string[];
  depthCeiling?: GrantDepth;
  sensitivityCeiling?: GrantSensitivity;
  actionCoupling?: ActionCoupling;
  expiresAt?: string | null;
  parentGrantId?: string | null;
  principalId?: string | null;
}

/** The collapsed grant a scope holds RIGHT NOW — the union of contexts across its effective grants,
 *  capped to the MOST RESTRICTIVE dial (conservative: leak ≫ gap). What the projection's mandate is
 *  built from. Empty contexts ⇒ the scope projects nothing (fail-closed). */
export interface EffectiveScope {
  contexts: string[];
  depthCeiling: GrantDepth;
  sensitivityCeiling: GrantSensitivity;
  actionCoupling: ActionCoupling;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A human tried to grant a context they don't own (DC1), or an invalid context id.
 *  The controller maps this to 403. Distinct from a DB/internal error. */
export class GrantValidationError extends Error {}

export class PostgresContextGrantRepository {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  /** DC1 enforcement: a human may grant ONLY contexts they own (or workspace-wide,
   *  owner-null, contexts) — never another member's context (esp. personal/sensitive).
   *  Throws GrantValidationError naming the un-grantable ids. RLS already fences the
   *  workspace; this fences ownership WITHIN it. The internal spawnAttenuated path is
   *  exempt: a child grant ⊆ a parent the human already created+validated. Call from
   *  the human-facing create path BEFORE createGrant. */
  async assertGrantableBy(granterPrincipalId: string | null, contexts: string[]): Promise<void> {
    if (!granterPrincipalId) throw new GrantValidationError('a context grant must be created by its human owner');
    const ids = [...new Set(contexts)];
    if (ids.length === 0) throw new GrantValidationError('a grant needs at least one context');
    const malformed = ids.filter((id) => !UUID_RE.test(id));
    if (malformed.length) throw new GrantValidationError(`invalid context id(s): ${malformed.join(', ')}`);
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.context
         WHERE id = ANY($1::uuid[]) AND status = 'active' AND workspace_id = ${WS}
           AND (owner_principal_id = $2 OR owner_principal_id IS NULL)`,
      [ids, granterPrincipalId],
    );
    const grantable = new Set(r.rows.map((x) => x.id));
    const bad = ids.filter((id) => !grantable.has(id));
    if (bad.length) throw new GrantValidationError(`not yours to grant (or not an active context): ${bad.join(', ')}`);
  }

  async createGrant(input: CreateGrantInput): Promise<ContextGrant> {
    const r = await this.db.query<GrantDbRow>(
      `INSERT INTO workspace.context_grant
         (workspace_id, from_principal_id, to_scope_kind, to_scope_id, parent_grant_id, context_ids,
          depth_ceiling, sensitivity_ceiling, action_coupling, expires_at, created_by_principal_id)
       VALUES (${WS}, $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
       RETURNING ${COLS}`,
      [
        input.fromPrincipalId ?? null, input.toScope.kind, input.toScope.id, input.parentGrantId ?? null,
        JSON.stringify([...new Set(input.contexts)]), input.depthCeiling ?? 'items',
        input.sensitivityCeiling ?? 'financial', input.actionCoupling ?? 'read-only',
        input.expiresAt ?? null, input.principalId ?? null,
      ],
    );
    return this.map(r.rows[0]);
  }

  async getGrant(id: string): Promise<ContextGrant | null> {
    const r = await this.db.query<GrantDbRow>(`SELECT ${COLS} FROM workspace.context_grant WHERE id = $1 AND workspace_id = ${WS} LIMIT 1`, [id]);
    return r.rows[0] ? this.map(r.rows[0]) : null;
  }

  /** Spawn an attenuated child grant for a sub-agent — the platform model guarantees child ⊆ parent
   *  on EVERY dial (the model attenuates; we persist the result). Returns null if the parent is gone. */
  async spawnAttenuated(parentGrantId: string, requested: AttenuateRequest, principalId?: string | null): Promise<ContextGrant | null> {
    const parent = await this.getGrant(parentGrantId);
    if (!parent) return null;
    const child = attenuateGrant(parent, requested);
    return this.createGrant({
      fromPrincipalId: child.fromPrincipalId,
      toScope: child.toScope,
      contexts: child.contexts,
      depthCeiling: child.depthCeiling,
      sensitivityCeiling: child.sensitivityCeiling,
      actionCoupling: child.actionCoupling,
      expiresAt: child.expiresAt,
      parentGrantId,
      principalId,
    });
  }

  /** Effective (non-revoked, non-expired, non-empty) grants for a scope, newest-first. */
  async effectiveGrants(toScopeId: string, now: Date = new Date()): Promise<ContextGrant[]> {
    const r = await this.db.query<GrantDbRow>(
      `SELECT ${COLS} FROM workspace.context_grant
        WHERE to_scope_id = $1 AND revoked = false AND workspace_id = ${WS}
        ORDER BY created_at DESC`,
      [toScopeId],
    );
    return r.rows.map((row) => this.map(row)).filter((g) => isGrantEffective(g, now));
  }

  /** CM5 — every grant in the workspace for the awareness table: active first, newest first. RLS-fenced,
   *  no scope filter (the owner sees the whole governance picture). Bounded for the read surface. */
  async listGrants(): Promise<ContextGrant[]> {
    const r = await this.db.query<GrantDbRow>(
      `SELECT ${COLS} FROM workspace.context_grant
        WHERE workspace_id = ${WS}
        ORDER BY revoked ASC, created_at DESC
        LIMIT 500`,
    );
    return r.rows.map((row) => this.map(row));
  }

  /** Collapse a scope's effective grants into the projection mandate — union of contexts, dials
   *  floored to the most restrictive (conservative; per-context depth is a later refinement). */
  async effectiveScope(toScopeId: string, now: Date = new Date()): Promise<EffectiveScope> {
    const grants = await this.effectiveGrants(toScopeId, now);
    const contexts = [...new Set(grants.flatMap((g) => g.contexts))];
    const floor = <T>(order: readonly T[], pick: (g: ContextGrant) => T, fallback: T): T =>
      grants.length ? grants.map(pick).reduce((a, b) => (order.indexOf(a) <= order.indexOf(b) ? a : b)) : fallback;
    return {
      contexts,
      depthCeiling: floor(DEPTH_ORDER, (g) => g.depthCeiling, 'items'),
      sensitivityCeiling: floor(SENS_ORDER, (g) => g.sensitivityCeiling, 'financial'),
      actionCoupling: floor(['read-only', 'draft', 'act'] as ActionCoupling[], (g) => g.actionCoupling, 'read-only'),
    };
  }

  /** T0-2 / F6 — the agent's outbound EGRESS scope: its in-scope contexts resolved to {id,
   *  sensitivity} + the floored grant action-coupling. The outbound dispatcher feeds this to
   *  `evaluateEgressCoupling` before any external side-effect. Returns null when the agent holds NO
   *  effective context grants (ungoverned ⇒ no context to exfil ⇒ the clamp doesn't apply), which is
   *  what keeps the gate non-breaking for the current fleet. */
  async egressScope(toScopeId: string, now: Date = new Date()): Promise<{ contexts: EgressContext[]; actionCoupling: ActionCoupling } | null> {
    const eff = await this.effectiveScope(toScopeId, now);
    if (eff.contexts.length === 0) return null;
    const r = await this.db.query<{ id: string; sensitivity_default: EgressSensitivity }>(
      `SELECT id, sensitivity_default FROM workspace.context
        WHERE id = ANY($1::uuid[]) AND workspace_id = ${WS}`,
      [eff.contexts],
    );
    return {
      contexts: r.rows.map((row) => ({ id: row.id, sensitivity: row.sensitivity_default })),
      actionCoupling: eff.actionCoupling,
    };
  }

  /** §10.4-b — revoke a grant: stops future reads INSTANTLY (the projection re-reads effective grants
   *  live) + QUARANTINES knowledge/memory derived under the revoked contexts (flagged for "purge now",
   *  never silently deleted). Returns the count of items quarantined, or null if the grant is missing. */
  async revoke(grantId: string): Promise<{ quarantinedKnowledge: number } | null> {
    return this.db.transaction(async (client) => {
      const g = await client.query<{ context_ids: string[] }>(
        `UPDATE workspace.context_grant SET revoked = true, revoked_at = now(), updated_at = now()
          WHERE id = $1 AND workspace_id = ${WS} RETURNING context_ids`,
        [grantId],
      );
      if (!g.rows[0]) return null;
      const contexts = (g.rows[0].context_ids ?? []) as string[];
      let quarantinedKnowledge = 0;
      if (contexts.length) {
        const q = await client.query(
          `UPDATE workspace.knowledge_item SET quarantined_at = now()
            WHERE workspace_id = ${WS} AND quarantined_at IS NULL AND status = 'active'
              AND context_ids ?| $1::text[]`,
          [contexts],
        );
        quarantinedKnowledge = q.rowCount ?? 0;
      }
      return { quarantinedKnowledge };
    });
  }

  /** "Purge now" (§10.4-b) — hard-retire the quarantined items the owner chose not to keep. */
  async purgeQuarantined(): Promise<number> {
    const r = await this.db.query(
      `UPDATE workspace.knowledge_item SET status = 'retired', retired_at = now()
        WHERE workspace_id = ${WS} AND quarantined_at IS NOT NULL AND status = 'active'`,
    );
    return r.rowCount ?? 0;
  }

  private map(r: GrantDbRow): ContextGrant {
    return {
      id: r.id,
      fromPrincipalId: r.from_principal_id,
      toScope: { kind: r.to_scope_kind, id: r.to_scope_id },
      parentGrantId: r.parent_grant_id,
      contexts: (r.context_ids ?? []) as string[],
      depthCeiling: r.depth_ceiling,
      sensitivityCeiling: r.sensitivity_ceiling,
      actionCoupling: r.action_coupling,
      expiresAt: r.expires_at,
      revoked: r.revoked,
    };
  }
}
