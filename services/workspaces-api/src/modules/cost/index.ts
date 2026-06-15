// 🟢 MODULE INDEX - WS3 cost module public surface.
//
// One import for the rest of workspaces-api: `import { CostModule } from
// '@modules/cost'`. The CostConsumer + CostController + costRoutes (added in
// steps 2-5) export from here too as they land.

export { CostModule, type RecordResult } from './application/CostModule';
export { CapService, type CapEvaluation, type CapWindowSnapshot } from './application/CapService';
export { CostStreamHub, type CostStreamEvent } from './application/CostStreamHub';
export { ToolEventModule } from './application/ToolEventModule';
export { LlmCallEventModule } from './application/LlmCallEventModule';
export { CostController } from './presentation/CostController';
export { ModelsController } from './presentation/ModelsController';
export { createCostRoutes } from './presentation/costRoutes';
export { PostgresCostLedgerRepository } from './infrastructure/PostgresCostLedgerRepository';
export { CostConsumer } from './infrastructure/CostConsumer';
export type {
  CostEventInput,
  CostEventRow,
  InsertResult,
  WorkspaceCostCap,
  Engine,
  Mode,
  CapState,
  CapWindow,
  BatchInsertResult
} from './domain/types';
