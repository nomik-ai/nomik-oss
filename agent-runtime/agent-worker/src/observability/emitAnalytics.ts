// 🟦 OBSERVABILITY — TOOL-ECONOMICS Phase 3 — analytics fire-and-forget HTTP emitter.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.5 (zero UX latency) + §0.8 (HTTP transport)
// + §0.9 (max-fidelity payload).
//
// PUBLIC SURFACE (synchronous, never throws):
//   beginTurn(runId, ctx)                       — start accumulating events for a turn
//   appendToolEvent(runId, entry)                — record one tool invocation
//   appendLlmCallEvent(runId, entry)             — record one HTTP call to LLM provider
//   flushTurn(runId, finalCtx)                   — POST the batch fire-and-forget
//   abortTurn(runId)                             — discard buffer (mid-flight cancel)
//
// §0.5 invariants enforced:
//   • All public APIs synchronous return → no await on the hot path
//   • Bounded buffer (max 50 tools + max 30 llm calls per turn — matches schema)
//   • fetch() is fired with .catch(); we NEVER await the response
//   • Failure to POST is logged, never raised
//   • Env flag EMIT_ANALYTICS gates the whole module — 'off' makes every public call a no-op
//
// Rationale for buffer-then-POST (not per-event publish):
//   • One HTTP request per turn instead of ~10 — workspaces-api endpoint load minimized
//   • Atomic write at the receiver (single PG transaction)
//   • Worker memory ~10-30KB per active turn (acceptable per §0.5)

import { randomUUID } from 'node:crypto';
import type { ToolEventInput, LlmCallEventInput } from '@nomik/agent-engine';

// The two event SHAPES moved to @nomik/agent-engine (they ride the engines' events() stream);
// re-exported here so existing import sites keep working. The EMITTER below stays host-side.
export type { ToolEventInput, LlmCallEventInput };

// ── Configuration (read once at module load) ──────────────────────────────────

const EMIT_ANALYTICS = process.env.EMIT_ANALYTICS !== 'off'; // default ON per ASK-LA-7
const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL || '';
const WORKSPACE_ID = process.env.WORKSPACE_ID || '';
const AGENT_ID = process.env.AGENT_ID || '';
const AGENT_KIND: 'oracle' | 'specialist' = process.env.AGENT_KIND === 'oracle' ? 'oracle' : 'specialist';
const AGENT_ROLE = process.env.AGENT_ROLE || undefined;
const AGENT_MODEL = process.env.AGENT_MODEL || undefined;
const RUNTIME_GIT_SHA = process.env.AGENT_RUNTIME_GIT_SHA || undefined;
const RUNTIME_SEMVER = process.env.AGENT_RUNTIME_SEMVER || undefined;
const RUNTIME_BUILT_AT = process.env.AGENT_RUNTIME_BUILT_AT || undefined;
const SANDBOX_ID = process.env.SANDBOX_ID || undefined;
const ANALYTICS_FETCH_TIMEOUT_MS = Number(process.env.S2S_FETCH_TIMEOUT_MS || 10_000);

// Bounded array caps — match TurnDetailIngestSchema in @nomik/platform/events.
// Exceeding either drops oldest (best-effort) so a runaway turn doesn't accumulate
// unbounded memory; the panel will under-count slightly which is the right tradeoff.
const MAX_TOOLS_PER_TURN = 50;
const MAX_LLM_CALLS_PER_TURN = 30;

// ── Public types (mirror TurnDetailIngestSchema entry shapes) ────────────────

export interface TurnContext {
  runId: string;
  sessionId?: string;
  threadId?: string;
  turnSeq: number;
}

export interface FlushContext {
  turnStartedAt: string;
  turnEndedAt: string;
  turnLatencyMs: number;
  turnTtftMs?: number;
  turnInterrupted?: boolean;
  toolCallsCount: number;
  llmCallsCount: number;
  apiCallsCount: number;
  toolErrorsCount?: number;
  retriesCount?: number;
  iterCount?: number;
  assemblyContextPct?: number;
  ceremonyRatio?: number;
  bytesCatalogFirst?: number;
  bytesHistoryFirst?: number;
  bytesSystemFirst?: number;
  bytesTurnFirst?: number;
  promptShaFirst?: string;
  toolsCatalogShaFirst?: string;
  historyRepaired?: { repaired: boolean; dropped: number; reconciled: number };
  budgetNoteEmitted?: boolean;
  tokenSupplier?: () => string | null;  // returns Bearer token at flush time
}

// ── Internal state — per-turn buffers, indexed by runId ──────────────────────

interface TurnBuffer {
  ctx: TurnContext;
  toolEvents: ToolEventInput[];
  llmCallEvents: LlmCallEventInput[];
  droppedTools: number;
  droppedLlmCalls: number;
}

const buffers = new Map<string, TurnBuffer>();

// ── Logger seam — worker provides log({event, ...}) at registration time ─────

type LogFn = (entry: Record<string, unknown>) => void;
let log: LogFn = () => {}; // default no-op; worker calls registerLogger() once at boot

export function registerLogger(fn: LogFn): void {
  log = fn;
}

// ── Public API ───────────────────────────────────────────────────────────────

export function isEnabled(): boolean {
  return EMIT_ANALYTICS && !!WORKSPACES_API_URL && !!WORKSPACE_ID && !!AGENT_ID;
}

/** Begin accumulating events for a turn. Idempotent — if a buffer already exists
 *  for this runId (e.g. self-start retry), discards it and starts fresh. */
export function beginTurn(ctx: TurnContext): void {
  if (!isEnabled()) return;
  buffers.set(ctx.runId, {
    ctx,
    toolEvents: [],
    llmCallEvents: [],
    droppedTools: 0,
    droppedLlmCalls: 0,
  });
}

export function appendToolEvent(runId: string, entry: ToolEventInput): void {
  if (!isEnabled()) return;
  const buf = buffers.get(runId);
  if (!buf) return;  // beginTurn was never called or this is a stale append
  if (buf.toolEvents.length >= MAX_TOOLS_PER_TURN) {
    buf.droppedTools++;
    return;
  }
  // Fill defaults synchronously — never compute on hot path beyond what's in scope.
  if (!entry.eventId) entry.eventId = randomUUID();
  if (!entry.ts) entry.ts = new Date().toISOString();
  if (entry.schemaInvalid === undefined) entry.schemaInvalid = false;
  if (entry.isError === undefined) entry.isError = false;
  if (entry.structured === undefined) entry.structured = false;
  buf.toolEvents.push(entry);
}

export function appendLlmCallEvent(runId: string, entry: LlmCallEventInput): void {
  if (!isEnabled()) return;
  const buf = buffers.get(runId);
  if (!buf) return;
  if (buf.llmCallEvents.length >= MAX_LLM_CALLS_PER_TURN) {
    buf.droppedLlmCalls++;
    return;
  }
  if (!entry.eventId) entry.eventId = randomUUID();
  if (!entry.ts) entry.ts = new Date().toISOString();
  if (entry.retried === undefined) entry.retried = false;
  if (entry.retryIsInferred === undefined) entry.retryIsInferred = false;
  if (entry.thinkingEnabled === undefined) entry.thinkingEnabled = false;
  if (entry.interrupted === undefined) entry.interrupted = false;
  if (entry.streamAborted === undefined) entry.streamAborted = false;
  buf.llmCallEvents.push(entry);
}

/** Discard the buffer for a turn (e.g. cancelled before any work). */
export function abortTurn(runId: string): void {
  buffers.delete(runId);
}

/** Build the wire payload + fire-and-forget POST. Synchronous return; the
 *  fetch promise runs detached. Caller MUST NOT await this. */
export function flushTurn(runId: string, finalCtx: FlushContext): void {
  if (!isEnabled()) {
    buffers.delete(runId);
    return;
  }
  const buf = buffers.get(runId);
  if (!buf) return;
  buffers.delete(runId);

  // No tools and no calls — nothing to send (empty turn).
  if (buf.toolEvents.length === 0 && buf.llmCallEvents.length === 0) return;

  // ── Phase 3.5 LEARNING — gap_ms_before_next_call enrichment ──
  // After all calls landed, compute the gap between this call's wall_clock_ended_at
  // and the NEXT call's wall_clock_started_at within the turn. Lets the backoffice
  // detect "between-call worker bottlenecks" (long tool execution, MCP server slow,
  // history compaction, etc.). Sub-µs cost.
  if (buf.llmCallEvents.length > 1) {
    const ordered = [...buf.llmCallEvents].sort((a, b) => a.callSeq - b.callSeq);
    for (let i = 0; i < ordered.length - 1; i++) {
      const thisCall = ordered[i];
      const nextCall = ordered[i + 1];
      if (thisCall.wallClockEndedAt && nextCall.wallClockStartedAt) {
        const endMs = Date.parse(thisCall.wallClockEndedAt);
        const nextStartMs = Date.parse(nextCall.wallClockStartedAt);
        if (Number.isFinite(endMs) && Number.isFinite(nextStartMs) && nextStartMs > endMs) {
          thisCall.gapMsBeforeNextCall = nextStartMs - endMs;
        }
      }
    }
  }

  if (buf.droppedTools > 0 || buf.droppedLlmCalls > 0) {
    log({
      event: 'analytics_buffer_truncated',
      runId,
      droppedTools: buf.droppedTools,
      droppedLlmCalls: buf.droppedLlmCalls,
      maxTools: MAX_TOOLS_PER_TURN,
      maxLlmCalls: MAX_LLM_CALLS_PER_TURN,
    });
  }

  const payload = {
    schemaVersion: '1' as const,
    runId,
    sessionId: buf.ctx.sessionId,
    threadId: buf.ctx.threadId,
    turnSeq: buf.ctx.turnSeq,
    runtimeImageSha: RUNTIME_GIT_SHA,
    runtimeSemver: RUNTIME_SEMVER,
    runtimeBuiltAt: RUNTIME_BUILT_AT,
    sandboxId: SANDBOX_ID,
    agentKind: AGENT_KIND,
    agentRole: AGENT_ROLE,
    agentModelConfig: AGENT_MODEL,
    turnStartedAt: finalCtx.turnStartedAt,
    turnEndedAt: finalCtx.turnEndedAt,
    turnLatencyMs: finalCtx.turnLatencyMs,
    turnTtftMs: finalCtx.turnTtftMs,
    turnInterrupted: finalCtx.turnInterrupted ?? false,
    toolCallsCount: finalCtx.toolCallsCount,
    llmCallsCount: finalCtx.llmCallsCount,
    apiCallsCount: finalCtx.apiCallsCount,
    toolErrorsCount: finalCtx.toolErrorsCount ?? 0,
    retriesCount: finalCtx.retriesCount ?? 0,
    iterCount: finalCtx.iterCount ?? 0,
    assemblyContextPct: finalCtx.assemblyContextPct,
    ceremonyRatio: finalCtx.ceremonyRatio,
    bytesCatalogFirst: finalCtx.bytesCatalogFirst,
    bytesHistoryFirst: finalCtx.bytesHistoryFirst,
    bytesSystemFirst: finalCtx.bytesSystemFirst,
    bytesTurnFirst: finalCtx.bytesTurnFirst,
    promptShaFirst: finalCtx.promptShaFirst,
    toolsCatalogShaFirst: finalCtx.toolsCatalogShaFirst,
    historyRepaired: finalCtx.historyRepaired,
    budgetNoteEmitted: finalCtx.budgetNoteEmitted ?? false,
    toolEvents: buf.toolEvents,
    llmCallEvents: buf.llmCallEvents,
  };

  const token = finalCtx.tokenSupplier?.();
  if (!token) {
    log({ event: 'analytics_post_skipped_no_token', runId });
    return;
  }

  const url = `${WORKSPACES_API_URL}/v1/workspaces/${WORKSPACE_ID}/agents/${AGENT_ID}/analytics/turn-detail`;

  // FIRE-AND-FORGET — no await. The Promise is detached; any rejection lands in
  // .catch() and gets logged, never raised.
  fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(ANALYTICS_FETCH_TIMEOUT_MS),
  })
    .then(async (res) => {
      if (!res.ok) {
        let body = '';
        try { body = (await res.text()).slice(0, 200); } catch { /* */ }
        log({
          event: 'analytics_post_failed',
          runId,
          status: res.status,
          body,
        });
      }
    })
    .catch((err) => {
      log({
        event: 'analytics_post_error',
        runId,
        error: String((err as Error)?.message ?? err),
      });
    });
}

// ── Test seam — let test code drain pending buffers + observe state ──────────

export function __test__clearAllBuffers(): void {
  buffers.clear();
}
