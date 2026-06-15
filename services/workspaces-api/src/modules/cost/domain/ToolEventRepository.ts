// 🔵 DOMAIN LAYER — tool_event repository contract.
//
// The TS interface for the TOOL-ECONOMICS Phase 1 tool_event persistence.
// Consumers (ToolEventModule) type their dependency as this interface;
// PostgresToolEventRepository is the concrete implementation. Pure — no pg /
// express imports beyond the pg PoolClient transaction handle the batch insert
// rides. Per SERVICE-ARCHITECTURE-CANONICAL §7.

import type { PoolClient } from 'pg';
import type { ToolEventInput, BatchInsertResult } from './types';

export interface ToolEventRepository {
  insertMany(client: PoolClient, inputs: ToolEventInput[]): Promise<BatchInsertResult>;
}
