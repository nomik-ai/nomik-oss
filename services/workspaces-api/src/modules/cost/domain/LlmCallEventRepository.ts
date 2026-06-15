// 🔵 DOMAIN LAYER — llm_call_event repository contract.
//
// The TS interface for the TOOL-ECONOMICS Phase 1 llm_call_event persistence.
// Consumers (LlmCallEventModule) type their dependency as this interface;
// PostgresLlmCallEventRepository is the concrete implementation. Pure — no pg /
// express imports beyond the pg PoolClient transaction handle the batch insert
// rides. Per SERVICE-ARCHITECTURE-CANONICAL §7.

import type { PoolClient } from 'pg';
import type { LlmCallEventInput, BatchInsertResult } from './types';

export interface LlmCallEventRepository {
  insertMany(client: PoolClient, inputs: LlmCallEventInput[]): Promise<BatchInsertResult>;
}
