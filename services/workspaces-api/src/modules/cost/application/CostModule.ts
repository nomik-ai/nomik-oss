// 🟢 APPLICATION LAYER - WS3 cost module entry point.
//
// One funnel: producers (the NATS subscriber in step 1 follow-up; tests today)
// call `recordEvent(event)` with the @nomik/platform/events CostRecorded shape.
// The module decodes the envelope, wraps the insert in the workspace's RLS
// context, and delegates to the repo. Step 4 will add cap evaluation +
// cost.cap.* emission after the insert.
//
// Day-1 ingest is programmatic (the test calls this directly + the NATS
// subscriber adapter sits on top in a follow-up commit without changing this
// surface). Mirrors the NotificationsModule pattern (single ingestEvent funnel
// for producers, repo behind it).

import { Database } from '@nomik/platform';
import { CostRecordedSchema, type CostRecorded } from '@nomik/platform/events';
import type { Logger } from 'winston';
import { PostgresCostLedgerRepository } from '../infrastructure/PostgresCostLedgerRepository';
import type { CostLedgerRepository } from '../domain/CostLedgerRepository';
import { CapService, type CapEvaluation } from './CapService';
import type { CostEventInput, InsertResult } from '../domain/types';

export interface RecordResult {
  insert: InsertResult;
  // Step 4 — when an insert actually happens, evaluate the workspace's caps.
  // null if the insert was a dedupe (we don't re-evaluate; the original turn
  // already triggered it). Carries the per-window classification + the
  // `cost.cap.*` envelopes ready to publish.
  cap: CapEvaluation | null;
}

// Minimal slice of the oracle-quota repo CostModule needs to accrue Nomik-HOSTED (mode='managed')
// token usage so the free-tier hard cap can trip (DEEP-AUDIT §re-verify, FULLSTACK P0-2). An interface
// (not the concrete repo) keeps the cost module decoupled from the oracle-quota module's surface.
export interface OracleQuotaIncrementer {
  incrementTokens(delta: number): Promise<unknown>;
}

export class CostModule {
  readonly repo: CostLedgerRepository;
  readonly caps: CapService;
  private oracleQuota?: OracleQuotaIncrementer;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {
    this.repo = new PostgresCostLedgerRepository(db, logger);
    this.caps = new CapService(this.repo, logger);
  }

  /** Container wires the Oracle token-quota accumulator after both are constructed. Without it,
   *  managed token usage simply isn't metered (the prior P0-2 state) — byte-identical for tests /
   *  paths that don't set it. */
  setOracleQuota(q: OracleQuotaIncrementer): void {
    this.oracleQuota = q;
  }

  // Validate, map wire → row, insert under the workspace's RLS context.
  // On a fresh insert (not dedupe), evaluate workspace caps and return the
  // CapEvaluation alongside the InsertResult. The caller (NATS consumer wiring
  // in a follow-up) publishes the cap.emit envelopes + drives the runtime-api
  // pauseWorkspaceAgents path on hard-cap.
  //
  // Throws on schema mismatch (the producer is broken — surface it).
  async recordEvent(rawEvent: unknown): Promise<RecordResult> {
    const event = CostRecordedSchema.parse(rawEvent) as CostRecorded;
    const input = toInput(event);
    return this.db.runInWorkspace({ workspaceId: input.workspaceId }, async () => {
      const insert = await this.repo.insert(input);
      // P0-2 (DEEP-AUDIT §re-verify): accrue Nomik-HOSTED (mode='managed') token usage against the
      // workspace's oracle_quota so the free-tier hard cap actually trips. NOTHING incremented
      // tokens_used before, so the gate (tokens_used >= hard_cap) never fired → unlimited hosted
      // inference on the free tier. BYOK/local modes are the customer's OWN spend → not metered here.
      // Fresh inserts only (a deduped redelivery must not double-count). Runs on the same GUC-bound
      // connection (runInWorkspace) so incrementTokens' current_setting('app.current_workspace')
      // resolves to this workspace. Best-effort: a quota write must not nak the durable billing insert
      // (a redelivery would dedup the insert → lose the increment anyway) — fails OPEN, never closed.
      const quotaDelta = managedQuotaDelta(input, insert.inserted);
      if (quotaDelta > 0 && this.oracleQuota) {
        try {
          await this.oracleQuota.incrementTokens(quotaDelta);
        } catch (e) {
          this.logger.warn?.('cost: oracle-quota incrementTokens failed (managed turn not metered)', {
            workspaceId: input.workspaceId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      const cap = insert.inserted ? await this.caps.evaluate(input.workspaceId, input.agentId) : null;
      return { insert, cap };
    });
  }
}

/** Tokens to charge against the Oracle (Nomik-hosted) quota for one recorded cost event: the
 *  managed-mode billable tokens (input + output) on a FRESH insert; 0 for BYOK/local modes, a deduped
 *  redelivery, or a zero-token turn. Pure + exported — unit-locked in test/oracle-quota-meter-test.ts. */
export function managedQuotaDelta(
  input: { mode: string; tokensInput?: number | null; tokensOutput?: number | null },
  inserted: boolean,
): number {
  if (!inserted || input.mode !== 'managed') return 0;
  return Math.max(0, (input.tokensInput ?? 0) + (input.tokensOutput ?? 0));
}

// Map the camelCase wire shape into the repo's input. `priced` is derived
// from mode (local = unpriced by spec §4); a worker that sends a non-zero
// cost for a local turn is trusted (env override per pricing.mjs).
//
// TOOL-ECONOMICS Phase 0: 22 analytics-v1 fields appended. All optional — newer
// workers populate them from in-scope values; older workers omit them and the
// column stores NULL. The mapping is a flat carry-through.
function toInput(e: CostRecorded): CostEventInput {
  const p = e.payload;
  return {
    eventId: p.eventId,
    ts: new Date(e.emittedAt),
    workspaceId: e.workspaceId,
    agentId: p.agentId,
    sessionId: p.sessionId ?? null,
    threadId: p.threadId ?? null,
    squadId: p.squadId ?? null,
    engine: p.engine,
    model: p.model,
    mode: p.mode,
    tokensInput: p.tokensIn,
    tokensOutput: p.tokensOut,
    tokensReasoning: p.tokensReasoning,
    tokensCacheRead: p.tokensCacheRead,
    tokensCacheWrite: p.tokensCacheWrite,
    costUsd: p.costUsd,
    priced: p.mode !== 'local',

    // Phase 0 analytics-v1 carry-through (all optional)
    runId: p.runId ?? null,
    cacheHitRate: p.cacheHitRate ?? null,
    latencyMs: p.latencyMs ?? null,
    ttftMs: p.ttftMs ?? null,
    bytesCatalog: p.bytesCatalog ?? null,
    bytesHistory: p.bytesHistory ?? null,
    bytesSystem: p.bytesSystem ?? null,
    bytesTurn: p.bytesTurn ?? null,
    toolCallsCount: p.toolCallsCount ?? null,
    llmCallsCount: p.llmCallsCount ?? null,
    apiCallsCount: p.apiCallsCount ?? null,
    toolErrorsCount: p.toolErrorsCount ?? null,
    retriesCount: p.retriesCount ?? null,
    iterCount: p.iterCount ?? null,
    ceremonyRatio: p.ceremonyRatio ?? null,
    assemblyContextPct: p.assemblyContextPct ?? null,
    promptSha: p.promptSha ?? null,
    toolsCatalogSha: p.toolsCatalogSha ?? null,
    runtimeImageSha: p.runtimeImageSha ?? null,
    agentRole: p.agentRole ?? null,
    // ORACLE-UNIFICATION (D-ORC-23, §5 P3+P4): canonical agentKind only.
    agentKind: p.agentKind ?? null,
    turnInterrupted: p.turnInterrupted ?? null,
    historyRepairedCount: p.historyRepairedCount ?? null,
    budgetNoteEmitted: p.budgetNoteEmitted ?? null,
    // Phase 3.5 learning extensions
    runOutcome: p.runOutcome ?? null,
    personaVersion: p.personaVersion ?? null,
    // next-UX P2 (goal spine) — cost-by-goal attribution
    goalId: p.goalId ?? null,
    // INTERACTION-TRACE Phase 1 — the saga span spine carry-through
    traceId: p.traceId ?? null,
    parentRunId: p.parentRunId ?? null,
    triggeredByMessageIds: p.triggeredByMessageIds ?? null
  };
}
