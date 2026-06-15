// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 1 — llm_call_event persistence.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 + §16.2 (table shape) + §0.9 (deep-dive columns).
//
// Mirror of PostgresToolEventRepository.insertMany — one row per HTTP call to an LLM provider,
// batched per turn via the same analytics-ingest transaction.
//
// RLS: same contract — callers MUST run inside db.runInWorkspace({ workspaceId }) so the
// llm_call_event_isolation policy passes.

import type { Database } from '@nomik/platform';
import type { PoolClient } from 'pg';
import type { Logger } from 'winston';
import type { LlmCallEventInput, BatchInsertResult } from '../domain/types';
import type { LlmCallEventRepository } from '../domain/LlmCallEventRepository';

export class PostgresLlmCallEventRepository implements LlmCallEventRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  /** Batch insert N llm-call events within a transaction. */
  async insertMany(client: PoolClient, inputs: LlmCallEventInput[]): Promise<BatchInsertResult> {
    if (inputs.length === 0) return { attempted: 0, inserted: 0, deduped: 0 };

    let inserted = 0;
    for (const input of inputs) {
      const r = await client.query<{ id: string }>(
        `INSERT INTO workspace.llm_call_event (
           event_id, ts, workspace_id, agent_id, session_id, thread_id,
           run_id, turn_seq, call_seq, iter,
           engine, provider, model, model_version_returned, endpoint, mode,
           provider_request_id, provider_region,
           request_bytes, response_bytes, streamed, stream_chunks, stream_aborted,
           temperature, top_p, max_tokens, thinking_enabled, thinking_budget_tokens,
           tool_choice, n_tools_offered,
           prompt_sha, tools_catalog_sha, cache_breakpoints, cache_blocks_marked,
           tokens_input, tokens_output, tokens_reasoning,
           tokens_cache_read, tokens_cache_write, tokens_total,
           latency_ms, ttft_ms, wall_clock_started_at, wall_clock_ended_at,
           http_status, finish_reason, finish_reason_raw,
           api_error_class, api_error_code, api_error_message,
           rate_limit_requests_remaining, rate_limit_tokens_remaining,
           rate_limit_requests_reset_after_sec, rate_limit_tokens_reset_after_sec,
           retried, retry_of, retry_reason, retry_is_inferred,
           cost_usd, pricing_table_version,
           cap_state, interrupted,
           -- Phase 3.5 learning extensions (mig 163)
           reasoning_chars, reasoning_truncated, gap_ms_before_next_call,
           -- Phase 3.5+ provider/region extension (mig 164)
           agent_region,
           -- 🧭 AUTO MODEL ROUTING (mig 262)
           effort, route_reason
         ) VALUES (
           $1,$2,$3,$4,$5,$6,
           $7,$8,$9,$10,
           $11,$12,$13,$14,$15,$16,
           $17,$18,
           $19,$20,$21,$22,$23,
           $24,$25,$26,$27,$28,
           $29,$30,
           $31,$32,$33,$34,
           $35,$36,$37,
           $38,$39,$40,
           $41,$42,$43,$44,
           $45,$46,$47,
           $48,$49,$50,
           $51,$52,$53,$54,
           $55,$56,$57,$58,
           $59,$60,
           $61,$62,
           $63,$64,$65,
           $66,
           $67,$68
         )
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id`,
        [
          input.eventId,                       // 1
          input.ts,                            // 2
          input.workspaceId,                   // 3
          input.agentId,                       // 4
          input.sessionId ?? null,             // 5
          input.threadId ?? null,              // 6
          input.runId,                         // 7
          input.turnSeq,                       // 8
          input.callSeq,                       // 9
          input.iter,                          // 10
          input.engine,                        // 11
          input.provider,                      // 12
          input.model,                         // 13
          input.modelVersionReturned ?? null,  // 14
          input.endpoint,                      // 15
          input.mode,                          // 16
          input.providerRequestId ?? null,     // 17
          input.providerRegion ?? null,        // 18
          input.requestBytes,                  // 19
          input.responseBytes,                 // 20
          input.streamed,                      // 21
          input.streamChunks ?? null,          // 22
          input.streamAborted,                 // 23
          input.temperature ?? null,           // 24
          input.topP ?? null,                  // 25
          input.maxTokens ?? null,             // 26
          input.thinkingEnabled,               // 27
          input.thinkingBudgetTokens ?? null,  // 28
          input.toolChoice ?? null,            // 29
          input.nToolsOffered ?? null,         // 30
          input.promptSha ?? null,             // 31
          input.toolsCatalogSha ?? null,       // 32
          input.cacheBreakpoints ?? null,      // 33
          input.cacheBlocksMarked ?? null,     // 34
          input.tokensInput,                   // 35
          input.tokensOutput,                  // 36
          input.tokensReasoning,               // 37
          input.tokensCacheRead,               // 38
          input.tokensCacheWrite,              // 39
          input.tokensTotal,                   // 40
          input.latencyMs,                     // 41
          input.ttftMs ?? null,                // 42
          input.wallClockStartedAt ?? null,    // 43
          input.wallClockEndedAt ?? null,      // 44
          input.httpStatus,                    // 45
          input.finishReason ?? null,          // 46
          input.finishReasonRaw ?? null,       // 47
          input.apiErrorClass ?? null,         // 48
          input.apiErrorCode ?? null,          // 49
          input.apiErrorMessage ?? null,       // 50
          input.rateLimitRequestsRemaining ?? null,        // 51
          input.rateLimitTokensRemaining ?? null,          // 52
          input.rateLimitRequestsResetAfterSec ?? null,    // 53
          input.rateLimitTokensResetAfterSec ?? null,      // 54
          input.retried,                       // 55
          input.retryOf ?? null,               // 56
          input.retryReason ?? null,           // 57
          input.retryIsInferred,               // 58
          input.costUsd,                       // 59
          input.pricingTableVersion ?? null,   // 60
          input.capState ?? null,              // 61
          input.interrupted,                   // 62
          // Phase 3.5
          input.reasoningChars ?? null,        // 63
          input.reasoningTruncated ?? false,   // 64
          input.gapMsBeforeNextCall ?? null,   // 65
          input.agentRegion ?? null,           // 66
          input.effort ?? null,                // 67 🧭 AUTO MODEL ROUTING
          input.routeReason ?? null            // 68
        ]
      );
      if (r.rowCount && r.rowCount > 0) inserted++;
    }

    const deduped = inputs.length - inserted;
    if (deduped > 0) {
      this.logger.debug?.('llm_call_event batch: silent dedupe via event_id', {
        attempted: inputs.length, inserted, deduped
      });
    }
    return { attempted: inputs.length, inserted, deduped };
  }
}
