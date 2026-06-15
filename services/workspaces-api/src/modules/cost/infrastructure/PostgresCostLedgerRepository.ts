// 🟡 INFRASTRUCTURE LAYER - WS3 cost ledger persistence.
//
// One funnel for `cost.recorded` events → `workspace.cost_event` row.
// The repo:
//   1. Maps the camelCase input (decoded from the @nomik/platform/events
//      CostRecordedSchema at the consumer trust boundary) to snake_case
//      columns. No re-mapping outside this file.
//   2. Inserts ON CONFLICT DO NOTHING — both event_id (worker's per-turn uuid)
//      and the natural key (agent_id, session_id, ts, thread_id) are unique
//      indexes per migration 060. A NATS redelivery (after a consumer crash)
//      is silently deduped; returns `inserted: false` so the caller can
//      decide whether to log + cap-evaluate again.
//   3. Reads the per-workspace cap row(s) for the Step 4 CapService.
//
// RLS context: the caller (CostConsumer) wraps each insert in
// db.runInWorkspace({ workspaceId }) so the cost_event_isolation policy
// passes. Inserting a row for workspace X under workspace Y's context = the
// policy denies (WITH CHECK).

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  CostEventInput,
  CostEventRow,
  InsertResult,
  WorkspaceCostCap,
  CapWindow
} from '../domain/types';
import type { CostLedgerRepository } from '../domain/CostLedgerRepository';

export class PostgresCostLedgerRepository implements CostLedgerRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async insert(input: CostEventInput): Promise<InsertResult> {
    // ON CONFLICT (event_id) DO NOTHING is the primary dedupe; the natural-
    // key UNIQUE index catches the secondary case where two distinct worker
    // event_ids map to the same turn (a worker bug — the row STILL doesn't
    // double-count). Use the more conservative path by trying event_id first;
    // the natural-key collision throws, which we soft-catch.
    try {
      // next-UX P3 — cost_event insert + cost_rollup accumulate ATOMICALLY. db.transaction composes
      // with the request's runInWorkspace (owns=false ⇒ same GUC-bound connection, so FORCEd RLS still
      // sees app.current_workspace inside the txn). The rollup upsert runs ONLY on a fresh (non-
      // deduped) insert, so NATS redelivery never double-counts; a rollback (e.g. the natural-key
      // collision below) undoes BOTH. The rollup inherits cost_event's goal_id (P2 goal spine —
      // the worker stamps it from the turn's run context; NULL = a goal-unattributed turn).
      const insertedId = await this.db.transaction(async (client) => {
        const r = await client.query<{
          id: string; workspace_id: string; agent_id: string; model: string; ts: Date;
          cost_usd: string; tokens_input: number; tokens_output: number;
          tokens_cache_read: number; tokens_cache_write: number; goal_id: string | null;
        }>(
          `INSERT INTO workspace.cost_event (
             event_id, ts, workspace_id, agent_id, session_id, thread_id, squad_id,
             engine, model, mode, tokens_input, tokens_output, tokens_reasoning,
             tokens_cache_read, tokens_cache_write,
             cost_usd, priced, cap_state,
             -- Phase 0 analytics-v1 extensions (mig 159)
             run_id, cache_hit_rate, latency_ms, ttft_ms,
             bytes_catalog, bytes_history, bytes_system, bytes_turn,
             tool_calls_count, llm_calls_count, api_calls_count,
             tool_errors_count, retries_count, iter_count,
             ceremony_ratio, assembly_context_pct,
             prompt_sha, tools_catalog_sha,
             runtime_image_sha, agent_role, agent_kind,
             turn_interrupted, history_repaired_count, budget_note_emitted,
             -- Phase 3.5 learning extensions (mig 163)
             run_outcome, persona_version,
             -- next-UX P2 goal spine (mig 207)
             goal_id,
             -- INTERACTION-TRACE Phase 1 saga span spine (mig 267)
             trace_id, parent_run_id, triggered_by_message_ids
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
             $19,$20,$21,$22,
             $23,$24,$25,$26,
             $27,$28,$29,
             $30,$31,$32,
             $33,$34,
             $35,$36,
             $37,$38,$39,
             $40,$41,$42,
             $43,$44,
             $45,
             $46,$47,$48
           )
           ON CONFLICT (event_id) DO NOTHING
           RETURNING id, workspace_id, agent_id, model, ts, cost_usd, tokens_input, tokens_output,
                     tokens_cache_read, tokens_cache_write, goal_id`,
          [
            input.eventId,
            input.ts,
            input.workspaceId,
            input.agentId,
            input.sessionId ?? null,
            input.threadId ?? null,
            input.squadId ?? null,
            input.engine,
            input.model,
            input.mode,
            input.tokensInput,
            input.tokensOutput,
            input.tokensReasoning,
            input.tokensCacheRead,
            input.tokensCacheWrite,
            input.costUsd,
            input.priced,
            input.capState ?? null,
            // Phase 0 analytics-v1
            input.runId ?? null,
            input.cacheHitRate ?? null,
            input.latencyMs ?? null,
            input.ttftMs ?? null,
            input.bytesCatalog ?? null,
            input.bytesHistory ?? null,
            input.bytesSystem ?? null,
            input.bytesTurn ?? null,
            input.toolCallsCount ?? null,
            input.llmCallsCount ?? null,
            input.apiCallsCount ?? null,
            input.toolErrorsCount ?? null,
            input.retriesCount ?? null,
            input.iterCount ?? null,
            input.ceremonyRatio ?? null,
            input.assemblyContextPct ?? null,
            input.promptSha ?? null,
            input.toolsCatalogSha ?? null,
            input.runtimeImageSha ?? null,
            input.agentRole ?? null,
            input.agentKind ?? null, // ORACLE-UNIFICATION (D-ORC-23, §5 P3+P4)
            input.turnInterrupted ?? null,
            input.historyRepairedCount ?? null,
            input.budgetNoteEmitted ?? null,
            // Phase 3.5
            input.runOutcome ?? null,
            input.personaVersion ?? null,
            // next-UX P2 goal spine
            input.goalId ?? null,
            // INTERACTION-TRACE Phase 1 saga span spine
            input.traceId ?? null,
            input.parentRunId ?? null,
            input.triggeredByMessageIds ?? null,
          ],
        );
        // A single INSERT … RETURNING — r.rows reliably reflects 1 (fresh) or 0 (event_id dedup).
        if (r.rows.length === 0) return null;
        const e = r.rows[0];
        await client.query(
          `INSERT INTO workspace.cost_rollup
             (workspace_id, bucket_day, agent_id, model, goal_id, cost_usd, tokens_in, tokens_out,
              tokens_cache_read, tokens_cache_write, turn_count)
           VALUES ($1, date_trunc('day', $2::timestamptz)::date, $3, $4, $5, $6, $7, $8, $9, $10, 1)
           ON CONFLICT ON CONSTRAINT uq_cost_rollup_bucket DO UPDATE SET
             cost_usd           = cost_rollup.cost_usd           + EXCLUDED.cost_usd,
             tokens_in          = cost_rollup.tokens_in          + EXCLUDED.tokens_in,
             tokens_out         = cost_rollup.tokens_out         + EXCLUDED.tokens_out,
             tokens_cache_read  = cost_rollup.tokens_cache_read  + EXCLUDED.tokens_cache_read,
             tokens_cache_write = cost_rollup.tokens_cache_write + EXCLUDED.tokens_cache_write,
             turn_count = cost_rollup.turn_count + 1,
             updated_at = now()`,
          [e.workspace_id, e.ts, e.agent_id, e.model, e.goal_id, e.cost_usd, e.tokens_input, e.tokens_output,
           e.tokens_cache_read, e.tokens_cache_write],
        );
        return e.id;
      });

      if (insertedId === null) {
        this.logger.debug?.('cost_event dedupe by event_id', { eventId: input.eventId });
        return { inserted: false, row: null };
      }
      // getById runs AFTER the txn commits → any pooled connection sees the row (no in-txn routing).
      const row = await this.getById(insertedId);
      return { inserted: true, row };
    } catch (e: any) {
      // Natural-key collision (different event_id but same agent/session/ts/thread).
      // Treat as dedupe; do NOT re-throw — a worker that emits dup wire events
      // shouldn't fail the consumer.
      // Database.mapDatabaseError translates pg `code` to a string; the original
      // pg code is preserved on `originalCode`. Catch 23505 (unique_violation)
      // and the natural-key index name in the detail/message.
      const pgCode = e?.originalCode ?? e?.code;
      if (pgCode === '23505' && /uq_cost_event_natural/.test(e?.detail || e?.message || '')) {
        this.logger.warn?.('cost_event natural-key dedupe (different event_id)', { eventId: input.eventId, agentId: input.agentId });
        return { inserted: false, row: null };
      }
      throw e;
    }
  }

  private async getById(id: string): Promise<CostEventRow | null> {
    const r = await this.db.query<any>(
      `SELECT id, event_id, ts, workspace_id, agent_id, session_id, thread_id,
              squad_id, engine, model, mode, tokens_input, tokens_output,
              tokens_reasoning, tokens_cache_read, tokens_cache_write,
              cost_usd, priced, cap_state, source,
              -- Phase 0 analytics-v1 (mig 159)
              run_id, cache_hit_rate, latency_ms, ttft_ms,
              bytes_catalog, bytes_history, bytes_system, bytes_turn,
              tool_calls_count, llm_calls_count, api_calls_count,
              tool_errors_count, retries_count, iter_count,
              ceremony_ratio, assembly_context_pct,
              prompt_sha, tools_catalog_sha,
              runtime_image_sha, agent_role, agent_kind,
              turn_interrupted, history_repaired_count, budget_note_emitted,
              -- Phase 3.5
              run_outcome, persona_version, feedback_polarity, feedback_at,
              -- INTERACTION-TRACE Phase 1 saga span spine (mig 267)
              trace_id, parent_run_id, triggered_by_message_ids
         FROM workspace.cost_event WHERE id = $1`,
      [id]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      eventId: row.event_id,
      ts: row.ts,
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      sessionId: row.session_id,
      threadId: row.thread_id,
      squadId: row.squad_id,
      engine: row.engine,
      model: row.model,
      mode: row.mode,
      tokensInput: row.tokens_input,
      tokensOutput: row.tokens_output,
      tokensReasoning: row.tokens_reasoning,
      tokensCacheRead: row.tokens_cache_read,
      tokensCacheWrite: row.tokens_cache_write,
      costUsd: Number(row.cost_usd),
      priced: row.priced,
      capState: row.cap_state,
      source: row.source,
      // Phase 0 analytics-v1
      runId: row.run_id,
      cacheHitRate: row.cache_hit_rate === null ? null : Number(row.cache_hit_rate),
      latencyMs: row.latency_ms,
      ttftMs: row.ttft_ms,
      bytesCatalog: row.bytes_catalog,
      bytesHistory: row.bytes_history,
      bytesSystem: row.bytes_system,
      bytesTurn: row.bytes_turn,
      toolCallsCount: row.tool_calls_count,
      llmCallsCount: row.llm_calls_count,
      apiCallsCount: row.api_calls_count,
      toolErrorsCount: row.tool_errors_count,
      retriesCount: row.retries_count,
      iterCount: row.iter_count,
      ceremonyRatio: row.ceremony_ratio === null ? null : Number(row.ceremony_ratio),
      assemblyContextPct: row.assembly_context_pct === null ? null : Number(row.assembly_context_pct),
      promptSha: row.prompt_sha,
      toolsCatalogSha: row.tools_catalog_sha,
      runtimeImageSha: row.runtime_image_sha,
      agentRole: row.agent_role,
      // ORACLE-UNIFICATION (D-ORC-23, §5 P3+P4): canonical agent_kind only.
      agentKind: row.agent_kind,
      turnInterrupted: row.turn_interrupted,
      historyRepairedCount: row.history_repaired_count,
      budgetNoteEmitted: row.budget_note_emitted,
      // Phase 3.5 learning extensions
      runOutcome: row.run_outcome,
      personaVersion: row.persona_version,
      feedbackPolarity: row.feedback_polarity,
      feedbackAt: row.feedback_at,
      // INTERACTION-TRACE Phase 1 — saga span spine
      traceId: row.trace_id,
      parentRunId: row.parent_run_id,
      triggeredByMessageIds: row.triggered_by_message_ids
    };
  }

  // Usage rollup powering GET /api/usage (Step 2 — the contract WS9 reads for
  // display-only spend visibility per D2). Returns totals + per-group rows.
  // `from`/`to` bound the time window (default = lifetime); `groupBy` chooses
  // the rollup axis. RLS scopes to the request's workspace.
  async getUsageRollup(
    workspaceId: string,
    opts: { from?: Date | null; to?: Date | null; groupBy?: 'agent' | 'model' | 'day' | null } = {}
  ): Promise<{
    totals: { costUsd: number; tokensIn: number; tokensOut: number; rowCount: number };
    rows: Array<{ key: string; costUsd: number; tokensIn: number; tokensOut: number; rowCount: number }>;
  }> {
    const params: any[] = [workspaceId, opts.from ?? null, opts.to ?? null];
    const whereTime = `AND ($2::timestamptz IS NULL OR ts >= $2)
                       AND ($3::timestamptz IS NULL OR ts <= $3)`;

    // Totals are a workspace-wide sum (always returned).
    const tot = await this.db.query<{ total: string; tin: string; tout: string; rc: string }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::text AS total,
              COALESCE(SUM(tokens_input), 0)::text AS tin,
              COALESCE(SUM(tokens_output), 0)::text AS tout,
              COUNT(*)::text AS rc
         FROM workspace.cost_event
         WHERE workspace_id = $1 ${whereTime}`,
      params
    );
    const totRow = tot.rows[0];
    const totals = {
      costUsd: Number(totRow?.total ?? 0),
      tokensIn: Number(totRow?.tin ?? 0),
      tokensOut: Number(totRow?.tout ?? 0),
      rowCount: Number(totRow?.rc ?? 0)
    };

    if (!opts.groupBy) return { totals, rows: [] };

    // The group-by column. Day is a date_trunc on ts; agent/model are raw cols.
    // (Squad is intentionally NOT exposed yet — Q-WS3-5 in the spec.)
    const groupCol =
      opts.groupBy === 'day'   ? `to_char(date_trunc('day', ts), 'YYYY-MM-DD')` :
      opts.groupBy === 'agent' ? `agent_id::text` :
      opts.groupBy === 'model' ? `model` :
      null;
    if (!groupCol) return { totals, rows: [] };

    const grp = await this.db.query<{ key: string; total: string; tin: string; tout: string; rc: string }>(
      `SELECT ${groupCol} AS key,
              COALESCE(SUM(cost_usd), 0)::text AS total,
              COALESCE(SUM(tokens_input), 0)::text AS tin,
              COALESCE(SUM(tokens_output), 0)::text AS tout,
              COUNT(*)::text AS rc
         FROM workspace.cost_event
         WHERE workspace_id = $1 ${whereTime}
         GROUP BY 1
         ORDER BY 2 DESC NULLS LAST
         LIMIT 1000`,
      params
    );
    const rows = grp.rows.map((r) => ({
      key: r.key,
      costUsd: Number(r.total),
      tokensIn: Number(r.tin),
      tokensOut: Number(r.tout),
      rowCount: Number(r.rc)
    }));
    return { totals, rows };
  }

  // next-UX P3 — the FAST dashboard read over the pre-aggregated cost_rollup (kept current by insert()).
  // Same shape as getUsageRollup but: reads cost_rollup not raw cost_event, from/to bound bucket_day,
  // rowCount sums turn_count (events per bucket), and adds the `goal` group dimension. RLS scopes to the
  // request's workspace (FORCEd); the WHERE workspace_id is defense-in-depth.
  async getRollup(
    workspaceId: string,
    opts: { from?: Date | null; to?: Date | null; groupBy?: 'agent' | 'model' | 'day' | 'goal' | null } = {}
  ): Promise<{
    totals: { costUsd: number; tokensIn: number; tokensOut: number; tokensCacheRead: number; tokensCacheWrite: number; rowCount: number };
    rows: Array<{ key: string; costUsd: number; tokensIn: number; tokensOut: number; tokensCacheRead: number; tokensCacheWrite: number; rowCount: number }>;
  }> {
    const params: any[] = [workspaceId, opts.from ?? null, opts.to ?? null];
    const whereTime = `AND ($2::date IS NULL OR bucket_day >= $2)
                       AND ($3::date IS NULL OR bucket_day <= $3)`;
    // The cache columns (mig 237) ride alongside tokens_in/out so the dashboard can show the cache-hit
    // ratio = cache_read / (cache_read + cache_write + input) without a second query.
    const tokenCols = `COALESCE(SUM(tokens_in), 0)::text AS tin,
                       COALESCE(SUM(tokens_out), 0)::text AS tout,
                       COALESCE(SUM(tokens_cache_read), 0)::text AS tcr,
                       COALESCE(SUM(tokens_cache_write), 0)::text AS tcw`;

    const tot = await this.db.query<{ total: string; tin: string; tout: string; tcr: string; tcw: string; rc: string }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::text AS total,
              ${tokenCols},
              COALESCE(SUM(turn_count), 0)::text AS rc
         FROM workspace.cost_rollup
         WHERE workspace_id = $1 ${whereTime}`,
      params
    );
    const t = tot.rows[0];
    const totals = {
      costUsd: Number(t?.total ?? 0),
      tokensIn: Number(t?.tin ?? 0),
      tokensOut: Number(t?.tout ?? 0),
      tokensCacheRead: Number(t?.tcr ?? 0),
      tokensCacheWrite: Number(t?.tcw ?? 0),
      rowCount: Number(t?.rc ?? 0),
    };
    if (!opts.groupBy) return { totals, rows: [] };

    const groupCol =
      opts.groupBy === 'day'   ? `to_char(bucket_day, 'YYYY-MM-DD')` :
      opts.groupBy === 'agent' ? `agent_id::text` :
      opts.groupBy === 'model' ? `model` :
      opts.groupBy === 'goal'  ? `COALESCE(goal_id::text, 'none')` :
      null;
    if (!groupCol) return { totals, rows: [] };

    const grp = await this.db.query<{ key: string; total: string; tin: string; tout: string; tcr: string; tcw: string; rc: string }>(
      `SELECT ${groupCol} AS key,
              COALESCE(SUM(cost_usd), 0)::text AS total,
              ${tokenCols},
              COALESCE(SUM(turn_count), 0)::text AS rc
         FROM workspace.cost_rollup
         WHERE workspace_id = $1 ${whereTime}
         GROUP BY 1
         ORDER BY 2 DESC NULLS LAST
         LIMIT 1000`,
      params
    );
    return {
      totals,
      rows: grp.rows.map((r) => ({
        key: r.key,
        costUsd: Number(r.total),
        tokensIn: Number(r.tin),
        tokensOut: Number(r.tout),
        tokensCacheRead: Number(r.tcr),
        tokensCacheWrite: Number(r.tcw),
        rowCount: Number(r.rc),
      })),
    };
  }

  // Sum cost_usd for the workspace over a fixed window (used by CapService Step 4
  // + GET /api/usage Step 2). RLS scopes the result to the request's workspace
  // — no need to filter by workspace_id in the WHERE clause once context is bound.
  async sumWindow(workspaceId: string, window: CapWindow): Promise<number> {
    const since = windowStart(window);
    const r = await this.db.query<{ total: string | null }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::text AS total
         FROM workspace.cost_event
         WHERE workspace_id = $1 AND ($2::timestamptz IS NULL OR ts >= $2)`,
      [workspaceId, since]
    );
    return Number(r.rows[0]?.total ?? 0);
  }

  // Read all cap rows for the workspace. Step 4's CapService evaluates each;
  // Step 2's GET /api/usage/caps surfaces them via the controller.
  async listCaps(workspaceId: string): Promise<WorkspaceCostCap[]> {
    const r = await this.db.query<any>(
      `SELECT workspace_id, window_kind, limit_usd, soft_pct, enabled,
              updated_by_principal_id, updated_at
         FROM workspace.workspace_cost_cap
         WHERE workspace_id = $1 AND enabled = TRUE`,
      [workspaceId]
    );
    return r.rows.map((row: any) => ({
      workspaceId: row.workspace_id,
      window: row.window_kind,
      limitUsd: Number(row.limit_usd),
      softPct: row.soft_pct,
      enabled: row.enabled,
      updatedByPrincipalId: row.updated_by_principal_id,
      updatedAt: row.updated_at
    }));
  }
}

function windowStart(window: CapWindow): Date | null {
  const now = new Date();
  if (window === 'lifetime') return null;
  if (window === 'day') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (window === 'month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return null;
}
