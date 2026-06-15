// 🔴 PRESENTATION LAYER — Step 9 "Confirm, correct, and hand off." The comprehension + discovery tiers
// project facts as PROPOSED claims (RD2 — never auto-confirmed). This surface is the owner's one-tap
// judgment: bless what's right (proposed → confirmed, so project() trusts it and it can authorize action)
// or reject what's wrong (→ dismissed, never resurfaced). The delegation gate the whole model turns on.
//
//   GET  /context/facts?status=proposed   — the facts awaiting judgment (member read)
//   POST /context/facts/:factId/confirm   — bless a fact (owner)
//   POST /context/facts/:factId/dismiss   — reject a fact (owner)

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, type AuthzRequest, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { PostgresGraphStore } from '../infrastructure/PostgresGraphStore';
import { PostgresDomainTypeStore } from '../infrastructure/PostgresDomainTypeStore';
import { providersFrom } from '../application/EnrichCompanies';
import type { FactStatus } from '../domain/Graph';

const LISTABLE: ReadonlySet<string> = new Set(['proposed', 'confirmed', 'dismissed']);

export class FactsController {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  // GET /context/facts?status=proposed&limit=
  async list(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const q = req.query as Record<string, unknown>;
      const status = (typeof q.status === 'string' && LISTABLE.has(q.status) ? q.status : 'proposed') as FactStatus;
      const limit = Math.min(500, Math.max(1, Number(q.limit) || 200));
      const facts = await new PostgresGraphStore(this.db, this.logger).listByStatus(status, limit);
      res.status(200).json(ApiResponse.success({ facts, status }, requestId));
    } catch (err) {
      this.logger.error?.('context.facts.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list facts', req.path, requestId));
    }
  }

  // POST /context/facts/:factId/confirm
  async confirm(req: AuthzRequest, res: Response): Promise<void> { await this.transition(req, res, 'confirmed'); }
  // POST /context/facts/:factId/dismiss
  async dismiss(req: AuthzRequest, res: Response): Promise<void> { await this.transition(req, res, 'dismissed'); }

  // GET /context/domains?status=proposed — the typed-per-domain verdicts awaiting the owner's judgment.
  async listDomains(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const status = (typeof req.query.status === 'string' && LISTABLE.has(req.query.status) ? req.query.status : 'proposed') as FactStatus;
      const r = await this.db.query(
        `SELECT domain, type, confidence, source, status FROM workspace.context_domain_type
          WHERE status = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid
          ORDER BY confidence DESC, domain LIMIT 200`, [status]);
      res.status(200).json(ApiResponse.success({ domains: r.rows, status }, requestId));
    } catch (err) {
      this.logger.error?.('context.domains.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list domain types', req.path, requestId));
    }
  }

  // GET /context/providers — D: "who runs your life" — the typed + enriched org domains (bank/lawyer/
  //   landlord/…) with their company identity + function-in-your-life. Member-gated read.
  async listProviders(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const rows = await new PostgresDomainTypeStore(this.db, this.logger).listProviders();
      res.status(200).json(ApiResponse.success({ providers: providersFrom(rows) }, requestId));
    } catch (err) {
      this.logger.error?.('context.providers.list.error', { error: (err as Error)?.message });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list providers', req.path, requestId));
    }
  }

  // POST /context/domains/:domain/confirm — bless a domain verdict; it becomes the owner's LEARNED lexicon.
  async confirmDomain(req: AuthzRequest, res: Response): Promise<void> { await this.domainTransition(req, res, 'confirmed'); }
  // POST /context/domains/:domain/dismiss
  async dismissDomain(req: AuthzRequest, res: Response): Promise<void> { await this.domainTransition(req, res, 'dismissed'); }

  private async domainTransition(req: AuthzRequest, res: Response, status: 'confirmed' | 'dismissed'): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const domain = String(req.params.domain || '').toLowerCase();
      if (!/^[a-z0-9.-]{3,253}$/.test(domain)) { res.status(422).json(ApiResponse.validationProblem('invalid domain', req.path, [], requestId)); return; }
      const { updated } = await new PostgresDomainTypeStore(this.db, this.logger).setStatus(domain, status);
      if (!updated) { res.status(404).json(ApiResponse.notFoundProblem('proposed domain verdict', domain, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ domain, status }, requestId));
    } catch (err) {
      this.logger.error?.('context.domains.transition.error', { error: (err as Error)?.message, status });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to update the domain verdict', req.path, requestId));
    }
  }

  private async transition(req: AuthzRequest, res: Response, status: 'confirmed' | 'dismissed'): Promise<void> {
    const requestId = uuidv4();
    try {
      if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
      const factId = String(req.params.factId || '');
      if (!/^[0-9a-f-]{36}$/i.test(factId)) { res.status(422).json(ApiResponse.validationProblem('invalid fact id', req.path, [], requestId)); return; }
      const { updated } = await new PostgresGraphStore(this.db, this.logger).setEdgeStatus(factId, status);
      // Not updated → the fact is gone, in another workspace, or already confirmed/dismissed (immutable).
      if (!updated) { res.status(404).json(ApiResponse.notFoundProblem('proposed fact', factId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ id: factId, status }, requestId));
    } catch (err) {
      this.logger.error?.('context.facts.transition.error', { error: (err as Error)?.message, status });
      res.status(500).json(ApiResponse.internalServerProblem(`Failed to ${status === 'confirmed' ? 'confirm' : 'dismiss'} the fact`, req.path, requestId));
    }
  }
}
