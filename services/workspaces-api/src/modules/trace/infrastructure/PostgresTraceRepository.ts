// 🟡 INFRASTRUCTURE — INTERACTION-TRACE Phase 2 — assemble a saga from the durable ledger.
//
// Reads ONLY (no writes). The interaction DAG is reconstructed from three tables that the
// worker already populates per turn:
//   • cost_event       — one row per turn (the node) + the saga span spine (mig 267):
//                        trace_id, parent_run_id, triggered_by_message_ids.
//   • tool_event       — child tool actions, joined by run_id.
//   • llm_call_event   — child LLM actions, joined by run_id.
//
// RLS: every query runs inside the request's workspaceContext (the GUC app.current_workspace
// is bound by the route middleware), so the FORCEd cost_event_isolation policy fences the read
// to one tenant. The explicit `WHERE workspace_id = $` is defense-in-depth, mirroring the cost
// repo's reads.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  InteractionTrace,
  TraceAction,
  TraceEdge,
  TraceFlag,
  TraceRepository,
  TraceResolveResult,
  TraceTurnNode,
} from '../domain/types';

interface TurnRow {
  run_id: string;
  parent_run_id: string | null;
  triggered_by_message_ids: string[] | null;
  agent_id: string;
  agent_kind: 'oracle' | 'specialist' | null;
  thread_id: string | null;
  goal_id: string | null;
  model: string;
  engine: string;
  cost_usd: string;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cache_hit_rate: string | null;
  latency_ms: number | null;
  ttft_ms: number | null;
  run_outcome: string | null;
  turn_interrupted: boolean | null;
  retries_count: number | null;
  iter_count: number | null;
  tool_calls_count: number | null;
  llm_calls_count: number | null;
  history_repaired_count: number | null;
  ts: Date;
}

interface ToolRow {
  run_id: string;
  tool_seq: number;
  turn_seq: number;
  tool_name: string;
  tool_class: string;
  tool_source: string;
  mcp_server_name: string | null;
  decision_ms: number | null;
  exec_ms: number;
  ok: boolean;
  is_error: boolean;
  error_code: string | null;
  input_bytes: number;
  output_bytes: number;
  ts: Date;
}

interface LlmRow {
  run_id: string;
  call_seq: number;
  iter: number;
  model: string;
  provider: string | null;
  endpoint: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_total: number;
  latency_ms: number;
  ttft_ms: number | null;
  http_status: number | null;
  finish_reason: string | null;
  api_error_class: string | null;
  api_error_code: string | null;
  cost_usd: string;
  retried: boolean;
  effort: string | null;
  route_reason: string | null;
  ts: Date;
}

// A turn's run_id is a UUID; its first 8 bytes (16 hex) are a valid W3C span id. Deterministic,
// so re-deriving on every read is stable (no stored span_id column needed for the OTLP mapping).
const spanIdOf = (runId: string): string => runId.replace(/-/g, '').slice(0, 16);
const w3cOf = (traceId: string): string => traceId.replace(/-/g, '');

// trace_id and run_id are UUID columns — comparing them against a non-uuid key makes Postgres
// throw 22P02 (invalid uuid syntax) on the cast, which would 500 a perfectly valid thread-id
// lookup like "global". Gate those two queries on a uuid-shaped key; the message-id (TEXT[]) and
// thread-id (TEXT) branches are safe for any input.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Outlier factor for the cost/latency anomaly flags — a turn ≥3× the saga median is flagged.
// Only fires on sagas with ≥3 turns and a positive median, so a one-turn interaction never
// flags itself.
const OUTLIER_FACTOR = 3;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export class PostgresTraceRepository implements TraceRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async resolve(workspaceId: string, key: string): Promise<TraceResolveResult | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;

    // Try each interpretation in priority order; the first hit wins. All are indexed probes
    // (idx_cost_event_trace / idx_cost_event_run / idx_cost_event_triggered_by + thread_id).
    // A bare UUID is ambiguous (could be a trace, a run, or a message id) — trace→run→message
    // is the most-specific-first order. threadId is usually a channel key ('global', 'dm.…'),
    // so it rarely collides with the UUID interpretations.

    // 1+2. UUID-shaped keys only: a traceId itself, or a runId (a turn). Skipped for non-uuid keys
    // so a thread id like "global" never hits the UUID cast (22P02).
    if (UUID_RE.test(trimmed)) {
      const asTrace = await this.db.query<{ trace_id: string }>(
        `SELECT trace_id FROM workspace.cost_event
          WHERE workspace_id = $1 AND trace_id = $2 LIMIT 1`,
        [workspaceId, trimmed],
      );
      if (asTrace.rows[0]) return { key: trimmed, traceId: asTrace.rows[0].trace_id, matchedAs: 'traceId' };

      const asRun = await this.db.query<{ trace_id: string | null }>(
        `SELECT trace_id FROM workspace.cost_event
          WHERE workspace_id = $1 AND run_id = $2 AND trace_id IS NOT NULL
          ORDER BY ts DESC LIMIT 1`,
        [workspaceId, trimmed],
      );
      if (asRun.rows[0]?.trace_id) return { key: trimmed, traceId: asRun.rows[0].trace_id, matchedAs: 'runId' };
    }

    // 3. Is it an inbound message id that triggered a turn?
    const asMsg = await this.db.query<{ trace_id: string | null }>(
      `SELECT trace_id FROM workspace.cost_event
        WHERE workspace_id = $1 AND $2 = ANY(triggered_by_message_ids) AND trace_id IS NOT NULL
        ORDER BY ts DESC LIMIT 1`,
      [workspaceId, trimmed],
    );
    if (asMsg.rows[0]?.trace_id) return { key: trimmed, traceId: asMsg.rows[0].trace_id, matchedAs: 'messageId' };

    // 4. Is it a thread/channel id? Return the most recent saga in that thread.
    const asThread = await this.db.query<{ trace_id: string | null }>(
      `SELECT trace_id FROM workspace.cost_event
        WHERE workspace_id = $1 AND thread_id = $2 AND trace_id IS NOT NULL
        ORDER BY ts DESC LIMIT 1`,
      [workspaceId, trimmed],
    );
    if (asThread.rows[0]?.trace_id) return { key: trimmed, traceId: asThread.rows[0].trace_id, matchedAs: 'threadId' };

    return null;
  }

  async assemble(workspaceId: string, traceId: string): Promise<InteractionTrace | null> {
    const turnsRes = await this.db.query<TurnRow>(
      `SELECT run_id, parent_run_id, triggered_by_message_ids, agent_id, agent_kind,
              thread_id, goal_id, model, engine, cost_usd,
              tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
              cache_hit_rate, latency_ms, ttft_ms, run_outcome, turn_interrupted,
              retries_count, iter_count, tool_calls_count, llm_calls_count, history_repaired_count, ts
         FROM workspace.cost_event
        WHERE workspace_id = $1 AND trace_id = $2 AND run_id IS NOT NULL
        ORDER BY ts ASC`,
      [workspaceId, traceId],
    );
    if (turnsRes.rows.length === 0) return null;

    const runIds = turnsRes.rows.map((r) => r.run_id);

    // Child actions for every turn in the saga — joined by the indexed run_id. ANY($::uuid[])
    // is a single indexed scan per table rather than N round-trips.
    const [toolsRes, llmsRes] = await Promise.all([
      this.db.query<ToolRow>(
        `SELECT run_id, tool_seq, turn_seq, tool_name, tool_class, tool_source, mcp_server_name,
                decision_ms, exec_ms, ok, is_error, error_code, input_bytes, output_bytes, ts
           FROM workspace.tool_event
          WHERE workspace_id = $1 AND run_id = ANY($2::uuid[])
          ORDER BY run_id, turn_seq, tool_seq`,
        [workspaceId, runIds],
      ),
      this.db.query<LlmRow>(
        `SELECT run_id, call_seq, iter, model, provider, endpoint,
                tokens_input, tokens_output, tokens_reasoning, tokens_total,
                latency_ms, ttft_ms, http_status, finish_reason, api_error_class, api_error_code,
                cost_usd, retried, effort, route_reason, ts
           FROM workspace.llm_call_event
          WHERE workspace_id = $1 AND run_id = ANY($2::uuid[])
          ORDER BY run_id, call_seq`,
        [workspaceId, runIds],
      ),
    ]);

    // Bucket actions by run_id.
    const actionsByRun = new Map<string, TraceAction[]>();
    for (const id of runIds) actionsByRun.set(id, []);
    for (const t of toolsRes.rows) {
      actionsByRun.get(t.run_id)?.push({
        kind: 'tool',
        toolSeq: t.tool_seq,
        turnSeq: t.turn_seq,
        toolName: t.tool_name,
        toolClass: t.tool_class,
        toolSource: t.tool_source,
        mcpServerName: t.mcp_server_name,
        decisionMs: t.decision_ms,
        execMs: t.exec_ms,
        ok: t.ok,
        isError: t.is_error,
        errorCode: t.error_code,
        inputBytes: t.input_bytes,
        outputBytes: t.output_bytes,
        ts: t.ts.toISOString(),
      });
    }
    for (const l of llmsRes.rows) {
      actionsByRun.get(l.run_id)?.push({
        kind: 'llm',
        callSeq: l.call_seq,
        iter: l.iter,
        model: l.model,
        provider: l.provider,
        endpoint: l.endpoint,
        tokensInput: l.tokens_input,
        tokensOutput: l.tokens_output,
        tokensReasoning: l.tokens_reasoning,
        tokensTotal: l.tokens_total,
        latencyMs: l.latency_ms,
        ttftMs: l.ttft_ms,
        httpStatus: l.http_status,
        finishReason: l.finish_reason,
        apiErrorClass: l.api_error_class,
        apiErrorCode: l.api_error_code,
        costUsd: Number(l.cost_usd),
        retried: l.retried,
        effort: l.effort,
        routeReason: l.route_reason,
        ts: l.ts.toISOString(),
      });
    }
    // Within a turn, order actions by their timestamp so the tool/llm waterfall reads true.
    for (const arr of actionsByRun.values()) {
      arr.sort((a, b) => a.ts.localeCompare(b.ts));
    }

    // Saga medians (for cost/latency outlier flags) — only meaningful with enough turns.
    const costs = turnsRes.rows.map((r) => Number(r.cost_usd)).filter((n) => n > 0);
    const lats = turnsRes.rows.map((r) => r.latency_ms).filter((n): n is number => typeof n === 'number' && n > 0);
    const enoughTurns = turnsRes.rows.length >= 3;
    const costMed = enoughTurns ? median(costs) : 0;
    const latMed = enoughTurns ? median(lats) : 0;

    const turns: TraceTurnNode[] = turnsRes.rows.map((r) => {
      const costUsd = Number(r.cost_usd);
      const flags: TraceFlag[] = [];
      if (r.run_outcome === 'failed') flags.push('error');
      if (r.run_outcome === 'tool_loop_max') flags.push('tool_loop_max');
      if (r.run_outcome === 'partial') flags.push('partial');
      if (r.turn_interrupted) flags.push('interrupted');
      if ((r.retries_count ?? 0) > 0) flags.push('retried');
      if ((r.history_repaired_count ?? 0) > 0) flags.push('history_repaired');
      if (costMed > 0 && costUsd >= costMed * OUTLIER_FACTOR) flags.push('cost_outlier');
      if (latMed > 0 && (r.latency_ms ?? 0) >= latMed * OUTLIER_FACTOR) flags.push('slow');

      return {
        kind: 'turn',
        runId: r.run_id,
        spanId: spanIdOf(r.run_id),
        parentRunId: r.parent_run_id,
        triggeredByMessageIds: r.triggered_by_message_ids ?? [],
        agentId: r.agent_id,
        agentKind: r.agent_kind,
        threadId: r.thread_id,
        goalId: r.goal_id,
        model: r.model,
        engine: r.engine,
        costUsd,
        tokensInput: r.tokens_input,
        tokensOutput: r.tokens_output,
        tokensReasoning: r.tokens_reasoning,
        tokensCacheRead: r.tokens_cache_read,
        tokensCacheWrite: r.tokens_cache_write,
        cacheHitRate: r.cache_hit_rate === null ? null : Number(r.cache_hit_rate),
        latencyMs: r.latency_ms,
        ttftMs: r.ttft_ms,
        outcome: r.run_outcome,
        interrupted: r.turn_interrupted,
        retries: r.retries_count,
        iterCount: r.iter_count,
        toolCallsCount: r.tool_calls_count,
        llmCallsCount: r.llm_calls_count,
        startedAt: r.ts.toISOString(),
        flags,
        actions: actionsByRun.get(r.run_id) ?? [],
      };
    });

    // Edges. `causes` links a turn to its parent ONLY when the parent is in THIS saga (a
    // delegation whose parent ran in another trace is a cross-saga link we don't draw here).
    // `consumes` links every inbound message id to the turn that consumed it.
    const runSet = new Set(runIds);
    const edges: TraceEdge[] = [];
    for (const t of turns) {
      if (t.parentRunId && runSet.has(t.parentRunId)) {
        edges.push({ type: 'causes', from: t.parentRunId, to: t.runId });
      }
      for (const mid of t.triggeredByMessageIds) {
        edges.push({ type: 'consumes', from: mid, to: t.runId });
      }
    }

    const agents = [...new Set(turns.map((t) => t.agentId))];
    const startedAt = turns[0]?.startedAt ?? null;
    const endedAt = turns[turns.length - 1]?.startedAt ?? null;
    const wallMs =
      startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null;

    const summary = {
      turns: turns.length,
      agents,
      costUsd: turns.reduce((s, t) => s + t.costUsd, 0),
      tokensIn: turns.reduce((s, t) => s + t.tokensInput, 0),
      tokensOut: turns.reduce((s, t) => s + t.tokensOutput, 0),
      toolCalls: toolsRes.rows.length,
      llmCalls: llmsRes.rows.length,
      errors: turns.filter((t) => t.outcome === 'failed').length,
      anomalies: turns.filter((t) => t.flags.length > 0).length,
      startedAt,
      endedAt,
      wallMs,
    };

    return {
      traceId,
      w3cTraceId: w3cOf(traceId),
      workspaceId,
      summary,
      turns,
      edges,
    };
  }
}
