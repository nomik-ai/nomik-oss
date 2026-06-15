// 🟢 APPLICATION LAYER — TOOL-ECONOMICS Phase 1 — analytics turn-detail ingest.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 (HTTP transport) + §0.9 (maximum-fidelity payload).
//
// Receives a validated TurnDetailIngest payload from POST /v1/workspaces/:id/agents/:agentId/
// analytics/turn-detail and persists the per-tool + per-call rows atomically via the two
// Modules (ToolEventModule, LlmCallEventModule) that own the wire→input mapping.
//
// Atomicity: db.runInWorkspace binds the RLS GUC + acquires a workspace-scoped client; the
// inner db.transaction wraps both module.recordBatch calls in BEGIN/COMMIT/ROLLBACK on that
// same client. Either both inserts land or neither — partial-fan-out failures roll back.
//
// Trust boundary: the caller (controller) has already Zod-validated against
// TurnDetailIngestSchema and verified that workspaceId/agentId in the URL match the JWT
// principal (assertSelf middleware). This use case trusts the shape and the identity.
//
// Idempotency: each tool/call row carries an event_id from the worker; ON CONFLICT
// (event_id) DO NOTHING silently dedupes a retry POST (e.g. worker restart mid-fire-and-
// forget).

import { Database } from '@nomik/platform';
import type { TurnDetailIngest } from '@nomik/platform/events';
import type { Logger } from 'winston';
import type { ToolEventModule, LlmCallEventModule, BatchInsertResult } from '../../modules/cost';

export interface IngestTurnDetailResult {
  toolEvents: BatchInsertResult;
  llmCallEvents: BatchInsertResult;
}

export class IngestTurnDetailUseCase {
  constructor(
    private readonly db: Database,
    private readonly toolModule: ToolEventModule,
    private readonly llmCallModule: LlmCallEventModule,
    private readonly logger: Logger
  ) {}

  async execute(
    workspaceId: string,
    agentId: string,
    payload: TurnDetailIngest
  ): Promise<IngestTurnDetailResult> {
    const ts = new Date(payload.turnEndedAt);
    const sessionId = payload.sessionId ?? null;
    const threadId = payload.threadId ?? null;

    return this.db.runInWorkspace({ workspaceId }, async () => {
      return this.db.transaction(async (client) => {
        const toolResult = await this.toolModule.recordBatch(
          client, workspaceId, agentId, payload.runId, sessionId, threadId, payload.toolEvents, ts
        );
        const llmCallResult = await this.llmCallModule.recordBatch(
          client, workspaceId, agentId, payload.runId, sessionId, threadId, payload.llmCallEvents, ts
        );

        this.logger.debug?.('analytics turn-detail ingested', {
          workspaceId,
          agentId,
          runId: payload.runId,
          turnSeq: payload.turnSeq,
          tools: toolResult,
          llmCalls: llmCallResult,
        });

        return { toolEvents: toolResult, llmCallEvents: llmCallResult };
      });
    });
  }
}
