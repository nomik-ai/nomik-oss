// 🟢 APPLICATION LAYER - TOOL-ECONOMICS Phase 1 — llm_call_event module entry point.
//
// Mirror of ToolEventModule for the per-HTTP-call layer. Same shape, same purpose: own
// the wire → input mapping in one place, expose a stable batch-insert seam.

import type { Database } from '@nomik/platform';
import type { LlmCallEventEntry } from '@nomik/platform/events';
import type { PoolClient } from 'pg';
import type { Logger } from 'winston';
import { PostgresLlmCallEventRepository } from '../infrastructure/PostgresLlmCallEventRepository';
import type { LlmCallEventRepository } from '../domain/LlmCallEventRepository';
import type { LlmCallEventInput, BatchInsertResult } from '../domain/types';

export class LlmCallEventModule {
  readonly repo: LlmCallEventRepository;

  constructor(
    db: Database,
    private readonly logger: Logger
  ) {
    this.repo = new PostgresLlmCallEventRepository(db, logger);
  }

  async recordBatch(
    client: PoolClient,
    workspaceId: string,
    agentId: string,
    runId: string,
    sessionId: string | null,
    threadId: string | null,
    entries: LlmCallEventEntry[],
    fallbackTs: Date
  ): Promise<BatchInsertResult> {
    const inputs: LlmCallEventInput[] = entries.map((e) =>
      mapEntry(e, workspaceId, agentId, runId, sessionId, threadId, fallbackTs)
    );
    return this.repo.insertMany(client, inputs);
  }
}

function mapEntry(
  e: LlmCallEventEntry,
  workspaceId: string,
  agentId: string,
  runId: string,
  sessionId: string | null,
  threadId: string | null,
  _fallbackTs: Date
): LlmCallEventInput {
  return {
    eventId: e.eventId,
    ts: new Date(e.ts),
    workspaceId,
    agentId,
    sessionId,
    threadId,
    runId,
    turnSeq: e.turnSeq,
    callSeq: e.callSeq,
    iter: e.iter,
    engine: e.engine,
    provider: e.provider,
    model: e.model,
    modelVersionReturned: e.modelVersionReturned ?? null,
    endpoint: e.endpoint,
    mode: e.mode,
    providerRequestId: e.providerRequestId ?? null,
    providerRegion: e.providerRegion ?? null,
    requestBytes: e.requestBytes,
    responseBytes: e.responseBytes,
    streamed: e.streamed,
    streamChunks: e.streamChunks ?? null,
    streamAborted: e.streamAborted,
    temperature: e.temperature ?? null,
    topP: e.topP ?? null,
    maxTokens: e.maxTokens ?? null,
    thinkingEnabled: e.thinkingEnabled,
    thinkingBudgetTokens: e.thinkingBudgetTokens ?? null,
    // 🧭 AUTO MODEL ROUTING — persist the routed effort + decision reason (mig 262).
    effort: e.effort ?? null,
    routeReason: e.routeReason ?? null,
    toolChoice: e.toolChoice ?? null,
    nToolsOffered: e.nToolsOffered ?? null,
    promptSha: e.promptSha ?? null,
    toolsCatalogSha: e.toolsCatalogSha ?? null,
    cacheBreakpoints: e.cacheBreakpoints ?? null,
    cacheBlocksMarked: e.cacheBlocksMarked ?? null,
    tokensInput: e.tokensInput,
    tokensOutput: e.tokensOutput,
    tokensReasoning: e.tokensReasoning,
    tokensCacheRead: e.tokensCacheRead,
    tokensCacheWrite: e.tokensCacheWrite,
    tokensTotal: e.tokensTotal,
    latencyMs: e.latencyMs,
    ttftMs: e.ttftMs ?? null,
    wallClockStartedAt: e.wallClockStartedAt ? new Date(e.wallClockStartedAt) : null,
    wallClockEndedAt: e.wallClockEndedAt ? new Date(e.wallClockEndedAt) : null,
    httpStatus: e.httpStatus,
    finishReason: e.finishReason ?? null,
    finishReasonRaw: e.finishReasonRaw ?? null,
    apiErrorClass: e.apiErrorClass ?? null,
    apiErrorCode: e.apiErrorCode ?? null,
    apiErrorMessage: e.apiErrorMessage ?? null,
    rateLimitRequestsRemaining: e.rateLimitRequestsRemaining ?? null,
    rateLimitTokensRemaining: e.rateLimitTokensRemaining ?? null,
    rateLimitRequestsResetAfterSec: e.rateLimitRequestsResetAfterSec ?? null,
    rateLimitTokensResetAfterSec: e.rateLimitTokensResetAfterSec ?? null,
    retried: e.retried,
    retryOf: e.retryOf ?? null,
    retryReason: e.retryReason ?? null,
    retryIsInferred: e.retryIsInferred,
    costUsd: e.costUsd,
    pricingTableVersion: e.pricingTableVersion ?? null,
    capState: e.capState ?? null,
    interrupted: e.interrupted,
    // Phase 3.5 learning extensions
    reasoningChars: e.reasoningChars ?? null,
    reasoningTruncated: e.reasoningTruncated ?? false,
    gapMsBeforeNextCall: e.gapMsBeforeNextCall ?? null,
    // Phase 3.5+ region telemetry
    agentRegion: e.agentRegion ?? null
  };
}
