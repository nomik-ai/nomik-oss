// 🔴 PRESENTATION LAYER — F3 Context Model: the projection read endpoint (CM5/CM6, DC8).
//
// GET /v1/workspaces/:id/context/project — the ONE awareness read. An agent (via the
// `context_project` MCP tool) or a member reads its clamped view here; it NEVER touches the raw
// graph (that path doesn't exist — the no-raw-graph-access gate enforces it). The grant is
// resolved server-side (ProjectContextUseCase): an agent can only narrow within the topic's
// contexts, never self-grant. Read-only; member-gated; FORCE-RLS bound to the workspace.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, type AuthzRequest, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { ProjectContextUseCase } from '../application/ProjectContextUseCase';
import type { ContextRepository } from '../domain/ContextRepository';
import { buildDossier } from '../application/BuildDossier';
import { DeepSeekDossierSynthesizer } from '../infrastructure/DeepSeekDossierSynthesizer';
import { PostgresDossierCacheStore } from '../infrastructure/PostgresDossierCacheStore';
import type { Depth, Temporal } from '../domain/projection';
import type { Sensitivity } from '../domain/types';

const DEPTHS = new Set<Depth>(['coarse', 'entities', 'items', 'facts']);
const SENSITIVITIES = new Set<Sensitivity>(['normal', 'financial', 'personal', 'sensitive']);

export class ProjectionController {
  constructor(private readonly uc: ProjectContextUseCase, private readonly repo: ContextRepository, private readonly logger: Logger, private readonly db?: Database) {}

  // GET /context/contexts/:contextId/dossier — the engagement dossier (B+C): the group's inside, built on
  // the clamped projection (never the raw graph) + a model "where it stands + next move". Member-gated read.
  async dossier(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const id = String(req.params.contextId);
      const ctx = await this.repo.getContext(id);
      if (!ctx) { res.status(404).json(ApiResponse.notFoundProblem('context', id, req.path, requestId)); return; }
      const dossier = await buildDossier({
        label: ctx.label,
        contextId: id,
        // includeProposed — the owner is curating: a freshly-swept context is PROPOSED, and its dossier
        // must show inside it (the agent-facing projection stays active-only + fail-closed). sensitivityCeiling
        // 'sensitive' — the owner sees the inside of their OWN context at any tier (a household/personal
        // dossier would otherwise be silently empty at the default 'financial' ceiling); the §10.4-a
        // owner-only clamp still hides personal/sensitive from a non-owner (excludeOwnerOnly).
        project: () => this.uc.execute({ id: req.principal!.id, type: req.principal!.type }, { contexts: [id], depth: 'facts', includeProposed: true, sensitivityCeiling: 'sensitive' }, { workspaceId: req.ctx?.workspaceId }),
        synthesizer: DeepSeekDossierSynthesizer.fromEnv(this.logger),
        cache: this.db ? new PostgresDossierCacheStore(this.db, this.logger) : null,
      });
      res.status(200).json(ApiResponse.success(dossier, requestId));
    } catch (err) {
      this.logger.error?.('context.dossier.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to build the dossier', req.path, requestId));
    }
  }

  // GET /context/project?contexts=a,b&topic=recordId&depth=items&sensitivity=financial&temporal=current
  async project(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const q = req.query as Record<string, unknown>;
      const contexts = typeof q.contexts === 'string' && q.contexts ? q.contexts.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const topicRecordId = typeof q.topic === 'string' && q.topic ? q.topic : undefined;
      const depth = typeof q.depth === 'string' && DEPTHS.has(q.depth as Depth) ? (q.depth as Depth) : undefined;
      const sensitivityCeiling = typeof q.sensitivity === 'string' && SENSITIVITIES.has(q.sensitivity as Sensitivity) ? (q.sensitivity as Sensitivity) : undefined;
      const temporal: Temporal | undefined = q.temporal === 'history' ? 'history' : q.temporal === 'current' ? 'current' : undefined;

      const view = await this.uc.execute(
        { id: req.principal.id, type: req.principal.type },
        { contexts, topicRecordId, depth, sensitivityCeiling, temporal },
        { workspaceId: req.ctx?.workspaceId },
      );
      res.status(200).json(ApiResponse.success(view, requestId));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '22P02') { // a bad topic/context id (not a uuid) — client mistake
        res.status(422).json(ApiResponse.validationProblem('`topic`/`contexts` must be valid ids', req.path, [], requestId)); return;
      }
      this.logger.error?.('context.project.error', { error: (err as Error)?.message, code });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to project context', req.path, requestId));
    }
  }
}
