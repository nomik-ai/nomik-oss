// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 1 — tool_event persistence.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 (HTTP transport) + §4 (table shape) + §0.9 (deep-dive).
//
// One funnel: the analytics-ingest HTTP route handler (POST /v1/workspaces/:id/agents/:agentId/
// analytics/turn-detail) calls insertMany() with the validated batch of tool events from the
// turn, inside a db.transaction() inside db.runInWorkspace() so RLS is bound + all-or-nothing
// atomicity holds. The repo:
//   1. Maps camelCase input (already Zod-validated at the controller trust boundary) →
//      snake_case columns.
//   2. INSERT ON CONFLICT (event_id) DO NOTHING — natural-key dedup on retry POST.
//
// RLS: callers MUST run inside db.runInWorkspace({ workspaceId }) so the tool_event_isolation
// policy passes (USING + WITH CHECK both verify workspace_id::text = current_setting('app.
// current_workspace', true)). Cross-tenant insert is structurally impossible at the policy layer.

import type { Database } from '@nomik/platform';
import type { PoolClient } from 'pg';
import type { Logger } from 'winston';
import type { ToolEventInput, BatchInsertResult } from '../domain/types';
import type { ToolEventRepository } from '../domain/ToolEventRepository';

export class PostgresToolEventRepository implements ToolEventRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  /** Batch insert N tool events within a transaction. The client argument is the
   *  transactional client from db.transaction(client => ...) so all inserts share
   *  one BEGIN/COMMIT with the sibling llm_call_event inserts and roll back together
   *  on any failure. ON CONFLICT (event_id) DO NOTHING — a retry POST silently dedupes;
   *  the count of successfully-inserted rows is returned alongside the deduped count. */
  async insertMany(client: PoolClient, inputs: ToolEventInput[]): Promise<BatchInsertResult> {
    if (inputs.length === 0) return { attempted: 0, inserted: 0, deduped: 0 };

    let inserted = 0;
    for (const input of inputs) {
      const r = await client.query<{ id: string }>(
        `INSERT INTO workspace.tool_event (
           event_id, ts, workspace_id, agent_id, session_id, thread_id,
           run_id, turn_seq, tool_seq,
           tool_name, tool_class, tool_source, tool_version, mcp_server_name, idempotency_key,
           readonly_hint, destructive_hint, idempotent_hint, openworld_hint,
           decision_ms, exec_ms,
           ok, schema_invalid, is_error, error_code, replay_of,
           input_bytes, output_bytes, structured,
           engine, model, mode, call_event_id,
           -- Phase 3.5 learning extension (mig 163)
           input_args_shape_sha
         ) VALUES (
           $1,$2,$3,$4,$5,$6,
           $7,$8,$9,
           $10,$11,$12,$13,$14,$15,
           $16,$17,$18,$19,
           $20,$21,
           $22,$23,$24,$25,$26,
           $27,$28,$29,
           $30,$31,$32,$33,
           $34
         )
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id`,
        [
          input.eventId,
          input.ts,
          input.workspaceId,
          input.agentId,
          input.sessionId ?? null,
          input.threadId ?? null,
          input.runId,
          input.turnSeq,
          input.toolSeq,
          input.toolName,
          input.toolClass,
          input.toolSource,
          input.toolVersion ?? null,
          input.mcpServerName,
          input.idempotencyKey ?? null,
          input.readOnlyHint,
          input.destructiveHint,
          input.idempotentHint,
          input.openWorldHint,
          input.decisionMs ?? null,
          input.execMs,
          input.ok,
          input.schemaInvalid,
          input.isError,
          input.errorCode ?? null,
          input.replayOf ?? null,
          input.inputBytes,
          input.outputBytes,
          input.structured,
          input.engine,
          input.model,
          input.mode,
          input.callEventId ?? null,
          input.inputArgsShapeSha ?? null
        ]
      );
      if (r.rowCount && r.rowCount > 0) inserted++;
    }

    const deduped = inputs.length - inserted;
    if (deduped > 0) {
      this.logger.debug?.('tool_event batch: silent dedupe via event_id', {
        attempted: inputs.length, inserted, deduped
      });
    }
    return { attempted: inputs.length, inserted, deduped };
  }
}
