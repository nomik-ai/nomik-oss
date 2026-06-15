// 🟢 APPLICATION LAYER - knowledge module composition (single construction site).
//
// Builds the knowledge slice ONCE — repo + embeddings + the four use cases +
// controller — and exposes the shared use cases (search / write) for in-process
// consumers (the Workflow engine's knowledge_query / knowledge_write steps, no
// MCP hop) plus a routes() factory for the HTTP surface. Replaces the old
// wireKnowledgeModule presentation factory, which double-constructed the slice
// (once for the routes, once for the workflow engine). The vault is threaded so
// the use cases resolve OPENAI_API_KEY per-workspace (WS-ISO #3: no host-env
// provider key reads). Mirrors CostModule / WorkflowsModule.

import type { Router, RequestHandler } from 'express';
import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { SearchKnowledgeUseCase } from './SearchKnowledgeUseCase';
import { WriteKnowledgeUseCase, type VaultKeyReader } from './WriteKnowledgeUseCase';
import { PromoteKnowledgeUseCase } from './PromoteKnowledgeUseCase';
import { ReembedKnowledgeUseCase } from './ReembedKnowledgeUseCase';
import { PostgresKnowledgeRepository } from '../infrastructure/PostgresKnowledgeRepository';
import type { KnowledgeRepository } from '../domain/KnowledgeRepository';
import { EmbeddingService } from '../infrastructure/EmbeddingService';
import { makeReranker } from '../domain/Reranker';
import { appEnv } from '../../../infrastructure/config/environment';
import { KnowledgeController } from '../presentation/KnowledgeController';
import { createKnowledgeRoutes } from '../presentation/routes';

export class KnowledgeModule {
  readonly repo: KnowledgeRepository;
  readonly embeddings: EmbeddingService;
  readonly search: SearchKnowledgeUseCase;
  readonly write: WriteKnowledgeUseCase;
  readonly promote: PromoteKnowledgeUseCase;
  readonly reembed: ReembedKnowledgeUseCase;
  readonly controller: KnowledgeController;

  constructor(
    private readonly db: Database,
    logger: Logger,
    vault: VaultKeyReader,
  ) {
    this.repo = new PostgresKnowledgeRepository(db, logger);
    this.embeddings = new EmbeddingService(logger);
    // S1: cross-encoder rerank after RRF. Backend selected by config
    // (appEnv.knowledge.rerank ← KNOWLEDGE_RERANK*); fail-open on any outage.
    const reranker = makeReranker(vault, logger, appEnv.knowledge.rerank);
    this.search = new SearchKnowledgeUseCase(this.repo, this.embeddings, vault, reranker);
    this.write = new WriteKnowledgeUseCase(this.repo, this.embeddings, vault);
    this.promote = new PromoteKnowledgeUseCase(this.repo, db);
    this.reembed = new ReembedKnowledgeUseCase(db, this.repo, this.embeddings, vault);
    this.controller = new KnowledgeController(this.search, this.write, this.promote, this.reembed, this.repo, logger);
  }

  /** Mount the knowledge HTTP surface under the caller's router. */
  routes(authMiddleware: RequestHandler): Router {
    return createKnowledgeRoutes(this.controller, authMiddleware, this.db);
  }
}
