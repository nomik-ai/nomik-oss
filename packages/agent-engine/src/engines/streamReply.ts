// Token-streaming the agent's REPLY (not its thinking-aloud prose).
//
// An agent's user-visible reply is the `message` argument of the `send_message`/`broadcast`
// squad tool (mcp-agent-server/src/index.ts:446) — NOT `assistant_text` (which is interim
// narration the worker logs to the activity trace but never posts as a message). So to make the
// chat bubble type out / voice TTS speak the first sentence early, we stream that ONE field's
// growing value out of the model's tool-call as it generates — the partial JSON arrives as
// `input_json_delta` (Anthropic) / `tool_calls[].function.arguments` fragments (OpenAI).
//
// Operator UX decision 2026-05-28; contract in docs/specs/AGENT-RUNTIME/REPLY-FEEL-AND-STREAMING.md §2.
//
// Layout: the LEAF helpers (REPLY_FIELD / isReplyTool / partialJsonStringField / DeltaCoalescer) are
// pure + SDK-free so they unit-test in isolation. `streamReplyTurn` (bottom) is the ONE shared
// streaming driver every engine runs through — it owns the transient-retry + circuit breaker
// (D-HEAL-7/8), the 50ms coalescing, barge-in, and assistant_delta emission, so each engine only
// supplies a thin SDK-specific `ReplyStreamSource` (open the stream + walk its events). No engine
// re-implements the retry/coalesce loop.

import { getBreaker, fullJitter, CircuitOpenError, MAX_ATTEMPTS } from '../resilience/retry';
import { classifyFailure, isOverload } from '../resilience/classifyFailure';

/** The JSON field that carries the reply text on every reply tool today. */
export const REPLY_FIELD = 'message';

/** Does this raw tool name (as the model called it — bare `send_message`, server-prefixed
 *  `mcp__squad__send_message`, or dotted) produce a user-visible reply whose `message` we stream? */
export function isReplyTool(rawName: string | undefined | null): boolean {
  if (!rawName) return false;
  return /(?:^|__|\.)(?:send_message|broadcast)$/.test(rawName);
}

/** Best-effort decode of the CURRENT value of a top-level string field from a GROWING/partial JSON
 *  object string (the accumulated `input_json_delta` so far). Returns the decoded characters revealed
 *  up to now — handling \n \t \r \" \\ \/ \b \f and \uXXXX, and holding back a trailing INCOMPLETE
 *  escape so a half-arrived `\u00` never emits garbage. Returns '' if the field hasn't started yet.
 *
 *  Designed to be called repeatedly as `buf` grows; the caller diffs against the length it last
 *  emitted to compute the new delta. We scan for `"<field>"` then `:` then the opening quote, so a
 *  `message` field anywhere in the object is found; the value reads until the first UNESCAPED closing
 *  quote (the value is complete) or end-of-buffer (still streaming — we return the partial prefix). */
export function partialJsonStringField(buf: string, field: string): string {
  const key = `"${field}"`;
  // Find the key, then walk past whitespace + ':' + whitespace to the value's opening quote.
  let k = buf.indexOf(key);
  if (k < 0) return '';
  let i = k + key.length;
  while (i < buf.length && /\s/.test(buf[i])) i++;
  if (buf[i] !== ':') return ''; // not a key:value (e.g. the literal text "message" inside another string)
  i++;
  while (i < buf.length && /\s/.test(buf[i])) i++;
  if (i >= buf.length) return ''; // colon arrived, value quote hasn't
  if (buf[i] !== '"') return '';   // value isn't a string (shouldn't happen for `message`)
  i++; // first char of the value

  let out = '';
  while (i < buf.length) {
    const c = buf[i];
    if (c === '\\') {
      if (i + 1 >= buf.length) break; // incomplete escape → hold back until the next chunk
      const e = buf[i + 1];
      if (e === 'u') {
        if (i + 6 > buf.length) break; // incomplete \uXXXX → hold back
        const code = parseInt(buf.slice(i + 2, i + 6), 16);
        out += Number.isNaN(code) ? buf.slice(i, i + 6) : String.fromCharCode(code);
        i += 6;
        continue;
      }
      const SIMPLE: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f' };
      out += SIMPLE[e] ?? e;
      i += 2;
      continue;
    }
    if (c === '"') break; // unescaped closing quote → value complete
    out += c;
    i++;
  }
  return out;
}

/** 50ms coalescing window (D-RFS-1) so a token-by-token stream doesn't fan out ~100 NATS events/sec
 *  per agent. Time-checked on each push (no timers): accumulate revealed text, release it when the
 *  window has elapsed, and `flush()` the remainder at block-stop / turn-end. */
export class DeltaCoalescer {
  private pending = '';
  private lastFlush = 0;
  constructor(private readonly windowMs = 50) {}

  /** Add newly-revealed text; returns text to emit NOW (window elapsed) or '' to keep buffering. */
  push(text: string, now: number = Date.now()): string {
    if (text) this.pending += text;
    if (this.pending && now - this.lastFlush >= this.windowMs) return this.flush(now);
    return '';
  }

  /** Release everything buffered (call at content-block stop and turn end). */
  flush(now: number = Date.now()): string {
    const out = this.pending;
    this.pending = '';
    this.lastFlush = now;
    return out;
  }
}

/** Per-turn streaming stats — reported once the stream has finished emitting (success OR mid-stream
 *  error after at least one emit). All times are wall-clock ms (`Date.now()` deltas, not perf marks)
 *  so they compare directly with worker-side `turnStartMs` / wire-side `emit_ms` timestamps. */
export interface DeltaStats {
  /** Number of coalesced flushes the driver emitted this turn. */
  count: number;
  /** Total characters revealed across all flushes (post-coalesce, what the wire actually carried). */
  charsTotal: number;
  /** Wall span from first emit to last emit, ms. 0 if a single emit. */
  spanMs: number;
  /** Inter-emit gap percentiles, ms. Gaps are last-flush→next-flush wall durations (post-50ms window). */
  gapMs: { p50: number; p95: number; p99: number };
}

/** Lifecycle hooks the engine wires into the shared driver. */
export interface ReplyStreamCtx {
  /** Per-(engine,model) circuit-breaker key, e.g. `claude:claude-sonnet-4-6`. */
  breakerKey: string;
  /** Count one transient-failure retry (turn_result telemetry). */
  onRetry: () => void;
  /** Publish the live stream so interrupt() can abort() it mid-generation; null on completion. */
  setStream: (s: { abort: () => void } | null) => void;
  /** Did the host request a cancel? An aborted stream is surfaced as interrupt, not a retryable error. */
  isInterrupted: () => boolean;
  /** Stamp time-to-first-token on the first revealed reply delta. */
  markTtft: () => void;
  /** Receive the per-turn streaming stats. Called once at stream completion (success path) BEFORE
   *  `source.final()` resolves, so the engine's turn_result emit can include the stats. Not called
   *  if zero emits happened (tool-only turns); engines should default the fields to undefined. */
  reportDeltaStats?: (stats: DeltaStats) => void;
}

/** Cheap nearest-rank percentile (sorted ascending). For ~20 samples per turn the sort cost is
 *  irrelevant; we recompute once at turn end, not per delta. */
function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[i];
}

/** The one engine-specific seam: open the provider's stream (abortable, for barge-in) and walk its
 *  events, YIELDING the reply text revealed so far in `send_message`'s `message` field (raw chunks —
 *  the driver coalesces); RETURN the provider's final assembled result. All the SDK-specific shape
 *  lives here; everything else is shared by `streamReplyTurn`. */
export interface ReplyStreamSource<TStream extends { abort: () => void }, TFinal> {
  open: () => TStream;
  /** Walk the stream, yielding the reply text revealed so far (raw chunks — the driver coalesces). */
  deltas: (stream: TStream) => AsyncGenerator<string>;
  /** Assemble the provider's final result once the stream is fully consumed. */
  final: (stream: TStream) => Promise<TFinal>;
}

/** The shared streaming driver (D-RFS-1) every engine runs through. Runs the provider stream under the
 *  SAME circuit breaker + full-jitter retry as the non-streaming path (D-HEAL-7/8), retrying ONLY before
 *  the first delta is emitted — re-streaming after a partial would double-speak the reply, so a
 *  mid-stream failure is thrown for the engine to surface with the usable partial. Coalesces revealed
 *  text to a 50ms window, emits `assistant_delta`, and returns the provider's final result so the engine
 *  loop is unchanged. interrupt() aborts the in-flight stream → the engine's interrupt path. */
export async function* streamReplyTurn<TStream extends { abort: () => void }, TFinal>(
  ctx: ReplyStreamCtx,
  source: ReplyStreamSource<TStream, TFinal>,
): AsyncGenerator<{ type: 'assistant_delta'; text: string }, TFinal> {
  const breaker = getBreaker(ctx.breakerKey);
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (!breaker.canRequest()) throw new CircuitOpenError(ctx.breakerKey);
    let emitted = false;
    let sawFirst = false;
    // Per-attempt streaming stats. Tracked only when there's ≥1 emit so retries-before-first-byte
    // (re-stream allowed; we never re-stream after a partial) reset cleanly.
    let firstEmitMs = 0;
    let lastEmitMs = 0;
    let charsTotal = 0;
    const gaps: number[] = [];
    const co = new DeltaCoalescer();
    const stream = source.open();
    ctx.setStream(stream);
    try {
      for await (const chunk of source.deltas(stream)) {
        if (!sawFirst) { sawFirst = true; ctx.markTtft(); }
        const out = co.push(chunk);
        if (out) {
          const now = Date.now();
          if (!emitted) { firstEmitMs = now; } else { gaps.push(now - lastEmitMs); }
          lastEmitMs = now;
          charsTotal += out.length;
          emitted = true;
          yield { type: 'assistant_delta', text: out };
        }
      }
      const rest = co.flush();
      if (rest) {
        const now = Date.now();
        if (!emitted) { firstEmitMs = now; } else { gaps.push(now - lastEmitMs); }
        lastEmitMs = now;
        charsTotal += rest.length;
        emitted = true;
        yield { type: 'assistant_delta', text: rest };
      }
      if (emitted) {
        const sorted = [...gaps].sort((a, b) => a - b);
        ctx.reportDeltaStats?.({
          count: gaps.length + 1, // emit count = gap count + 1
          charsTotal,
          spanMs: lastEmitMs - firstEmitMs,
          gapMs: { p50: pct(sorted, 0.5), p95: pct(sorted, 0.95), p99: pct(sorted, 0.99) },
        });
      }
      const final = await source.final(stream);
      breaker.recordSuccess();
      ctx.setStream(null);
      return final;
    } catch (err) {
      ctx.setStream(null);
      if (ctx.isInterrupted()) throw err;   // aborted by interrupt() → engine emits subtype:'interrupt'
      const c = classifyFailure(err);
      if (!c.retryable) throw err;          // terminal / malformed / context-overflow → engine's catch
      breaker.recordFailure(isOverload(c));
      lastErr = err;
      const isLast = attempt === MAX_ATTEMPTS - 1;
      if (emitted || isLast || !breaker.canRequest()) throw err; // never re-stream after a partial reply
      ctx.onRetry();
      await new Promise<void>((r) => setTimeout(r, Math.max(c.retryAfterMs ?? 0, fullJitter(attempt))));
    }
  }
  throw lastErr;
}
