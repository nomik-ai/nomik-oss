// 🟢 APPLICATION LAYER - TOOL-ECONOMICS Phase 1 — tool_event module entry point.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 + Phase 1 deliverables list.
//
// Mirrors the CostModule shape (single funnel for producers + repo behind it). Unlike
// CostModule, there's no cap-evaluation side-effect — the analytics path is pure write.
// The Module exists to:
//   1. Own the wire-shape → repo-input mapping (one place a future field change lives).
//   2. Provide a stable seam for cross-cutting concerns (sanity bounds, sampling, metrics)
//      without forcing the route handler / use case to touch the repo's column shape.
//   3. Keep parallelism with CostModule so a future contributor recognizes the pattern.

import type { Database } from '@nomik/platform';
import type { ToolEventEntry } from '@nomik/platform/events';
import type { PoolClient } from 'pg';
import type { Logger } from 'winston';
import { PostgresToolEventRepository } from '../infrastructure/PostgresToolEventRepository';
import type { ToolEventRepository } from '../domain/ToolEventRepository';
import type { ToolEventInput, BatchInsertResult } from '../domain/types';

export class ToolEventModule {
  readonly repo: ToolEventRepository;

  constructor(
    db: Database,
    private readonly logger: Logger
  ) {
    this.repo = new PostgresToolEventRepository(db, logger);
  }

  /** Persist a per-turn batch of validated tool events. Caller MUST be inside a
   *  db.runInWorkspace({ workspaceId }) and pass the transaction client from
   *  db.transaction(...) so the inserts share atomicity with the sibling llm_call
   *  batch and the RLS GUC is bound. */
  async recordBatch(
    client: PoolClient,
    workspaceId: string,
    agentId: string,
    runId: string,
    sessionId: string | null,
    threadId: string | null,
    entries: ToolEventEntry[],
    fallbackTs: Date
  ): Promise<BatchInsertResult> {
    const inputs: ToolEventInput[] = entries.map((e) =>
      mapEntry(e, workspaceId, agentId, runId, sessionId, threadId, fallbackTs)
    );
    return this.repo.insertMany(client, inputs);
  }
}

function mapEntry(
  e: ToolEventEntry,
  workspaceId: string,
  agentId: string,
  runId: string,
  sessionId: string | null,
  threadId: string | null,
  _fallbackTs: Date
): ToolEventInput {
  return {
    eventId: e.eventId,
    ts: new Date(e.ts),
    workspaceId,
    agentId,
    sessionId,
    threadId,
    runId,
    turnSeq: e.turnSeq,
    toolSeq: e.toolSeq,
    toolName: e.toolName,
    toolClass: e.toolClass,
    toolSource: e.toolSource,
    toolVersion: e.toolVersion ?? null,
    mcpServerName: e.mcpServerName,
    idempotencyKey: e.idempotencyKey ?? null,
    readOnlyHint: e.annotations.readOnlyHint,
    destructiveHint: e.annotations.destructiveHint,
    idempotentHint: e.annotations.idempotentHint,
    openWorldHint: e.annotations.openWorldHint,
    decisionMs: e.decisionMs ?? null,
    execMs: e.execMs,
    ok: e.ok,
    schemaInvalid: e.schemaInvalid,
    isError: e.isError,
    errorCode: e.errorCode ?? null,
    replayOf: e.replayOf ?? null,
    inputBytes: e.inputBytes,
    outputBytes: e.outputBytes,
    structured: e.structured,
    engine: e.engine,
    model: e.model,
    mode: e.mode,
    callEventId: e.callEventId ?? null,
    // Phase 3.5 learning extension — args-shape SHA (PII-safe).
    inputArgsShapeSha: e.inputArgsShapeSha ?? null
  };
}
