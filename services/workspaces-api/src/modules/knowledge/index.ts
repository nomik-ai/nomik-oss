// 🟢 MODULE INDEX - knowledge module public surface.
//
// One import for the rest of workspaces-api: `import { KnowledgeModule } from
// '@modules/knowledge'`. The Workflow engine consumes the shared search/write
// use cases off the constructed KnowledgeModule (.search / .write); other
// modules import the use-case / repo types from here too.

export { KnowledgeModule } from './application/KnowledgeModule';
export { SearchKnowledgeUseCase } from './application/SearchKnowledgeUseCase';
export { WriteKnowledgeUseCase, type VaultKeyReader } from './application/WriteKnowledgeUseCase';
export { PromoteKnowledgeUseCase } from './application/PromoteKnowledgeUseCase';
export { ReembedKnowledgeUseCase } from './application/ReembedKnowledgeUseCase';
export { PostgresKnowledgeRepository } from './infrastructure/PostgresKnowledgeRepository';
export type { KnowledgeRepository, KnowledgeInsertArgs } from './domain/KnowledgeRepository';
export { EmbeddingService } from './infrastructure/EmbeddingService';
export { KnowledgeController } from './presentation/KnowledgeController';
export { createKnowledgeRoutes } from './presentation/routes';
