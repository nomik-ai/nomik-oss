// 🔵 APPLICATION LAYER — F3/F5 Context Model: resolve the grant, project, log access (DC8/F5).
//
// The HTTP/MCP entry point to project(). It resolves WHICH contexts a principal may project, then
// hands a Mandate to ProjectContext, then writes the F5 access-log ("see who else saw"):
//   • a HUMAN owner projects the contexts THEY own (their whole graph; §4.1).
//   • an AGENT's awareness comes from its STORED, effective ContextGrants (F5) — revocable + dial-
//     capped + attenuated for sub-agents. No effective grant ⇒ nothing (RD4 / revoke is instant,
//     because effective grants are re-read live every projection). The grant's depth/sensitivity
//     ceilings CAP the request (it can narrow, never widen); a topic narrows within the grant.
// project() itself (the fail-closed, walk-clamped enforcement) is unchanged.

import type { Logger } from 'winston';
import type { ContextRepository } from '../domain/ContextRepository';
import type { ProjectContext } from './ProjectContext';
import type { PostgresContextGrantRepository } from '../infrastructure/PostgresContextGrantRepository';
import type { AuditLogService } from '../../audit/AuditLogService';
import { AUDIT_PRIMITIVES } from '../../audit/types';
import type { ProjectedView, ProjectionPrincipal, Depth, Temporal } from '../domain/projection';
import type { Sensitivity } from '../domain/types';

const DEPTH_ORDER: readonly Depth[] = ['coarse', 'entities', 'items', 'facts'];
const SENS_ORDER: readonly Sensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];
const floor = <T>(order: readonly T[], a: T, b: T): T => (order.indexOf(a) <= order.indexOf(b) ? a : b);

export interface ProjectRequest {
  contexts?: string[];        // optional NARROWING filter within the allowed set (never widens)
  topicRecordId?: string;     // WHAT — the spotlight; narrows an agent's grant within the topic
  depth?: Depth;
  sensitivityCeiling?: Sensitivity;
  temporal?: Temporal;
  /** Owner-curation: include PROPOSED contexts (the dossier of a not-yet-confirmed one). Honored only
   *  for a HUMAN owner — agents are ignored here + fail-closed to active in deriveScope. */
  includeProposed?: boolean;
}

export class ProjectContextUseCase {
  constructor(
    private readonly repo: ContextRepository,
    private readonly projector: ProjectContext,
    private readonly grants: PostgresContextGrantRepository,
    private readonly audit?: AuditLogService,
    private readonly logger?: Logger,
  ) {}

  async execute(principal: ProjectionPrincipal, req: ProjectRequest, opts: { workspaceId?: string } = {}): Promise<ProjectedView> {
    let allowed: string[];
    let ownerPrincipalId: string | null = null;
    let depthCap: Depth | undefined;
    let sensitivityCap: Sensitivity | undefined;

    const wantProposed = principal.type === 'human' && !!req.includeProposed;
    if (principal.type === 'human') {
      // Owner curation (dossier of a proposed context) also admits proposed; otherwise active-only.
      allowed = wantProposed
        ? await this.repo.listCuratableContextIdsOwnedBy(principal.id)
        : await this.repo.listActiveContextIdsOwnedBy(principal.id);
      ownerPrincipalId = principal.id; // the human owns their own projection → sees their personal contexts
    } else {
      // F5 — an agent's awareness IS its effective ContextGrants (revocable, attenuated, dial-capped).
      const eff = await this.grants.effectiveScope(principal.id);
      allowed = eff.contexts;
      ownerPrincipalId = await this.repo.resolveContextOwner(allowed);
      depthCap = eff.depthCeiling;
      sensitivityCap = eff.sensitivityCeiling;
      // a topic NARROWS within the grant (never widens it).
      if (req.topicRecordId) {
        const topicCtx = new Set(await this.repo.listActiveContextIdsForRecord(req.topicRecordId));
        allowed = allowed.filter((c) => topicCtx.has(c));
      }
    }

    const allowedSet = new Set(allowed);
    const contexts = req.contexts && req.contexts.length ? req.contexts.filter((c) => allowedSet.has(c)) : allowed;
    // The request can only NARROW the dials; the grant's ceiling caps it.
    const depth = req.depth ? (depthCap ? floor(DEPTH_ORDER, req.depth, depthCap) : req.depth) : depthCap;
    const sensitivityCeiling = req.sensitivityCeiling ? (sensitivityCap ? floor(SENS_ORDER, req.sensitivityCeiling, sensitivityCap) : req.sensitivityCeiling) : sensitivityCap;

    const view = await this.projector.project({
      principal,
      topic: req.topicRecordId ? { recordId: req.topicRecordId } : null,
      mandate: { contexts, ownerPrincipalId, depthCeiling: depth, sensitivityCeiling, temporal: req.temporal, includeProposed: wantProposed },
    });

    await this.logAccess(principal, view, opts.workspaceId);
    return view;
  }

  /** F5 access-log — record who/which-agent projected which contexts, when, at what depth (best-
   *  effort; never the projected content). The trust contract: "see, delete, AND see who else saw." */
  private async logAccess(principal: ProjectionPrincipal, view: ProjectedView, workspaceId?: string): Promise<void> {
    if (!this.audit || !workspaceId) return;
    await this.audit.emit({
      workspaceId,
      principalId: principal.id,
      primitive: AUDIT_PRIMITIVES.CONTEXT_PROJECT,
      ctx: {
        principalType: principal.type,
        contexts: view.contexts,
        topicRecordId: view.scope.topicRecordId,
        depth: view.scope.depth,
        counts: view.counts,
        contextsDropped: view.clamp.contextsDropped,
      },
      outcome: 'ok',
    });
  }
}
