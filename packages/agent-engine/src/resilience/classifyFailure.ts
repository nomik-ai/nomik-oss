// Engine-blind failure taxonomy — D-HEAL-6, AGENT-RESILIENCE-AND-SELF-HEALING.md §4.1.
//
// One classifier for raw provider/exec errors across all five engines. Downstream uses it to pick a
// recovery strategy (P2 retry/backoff + circuit breaker, P7 escalation): the WRONG strategy per class
// is itself a bug — blind-retrying a 400 just re-fails, retrying a quota-exhausted 429 wastes 30s+ and
// a budget. Truncation (max_tokens) and tool_error are handled by their own modules (truncation.ts,
// the registry's is_error path); this covers thrown/returned ERRORS.
//
// SOTA grounding (2025–26 field reports): distinguish 429-rate-limit (retry) from 429-quota/billing
// (fail fast — inspect the body, not just the code); 529/503 are provider-overload (retry briefly,
// trip the breaker fast); 400 invalid_request is never retryable.

export type FailureClass =
  | 'transient'         // retry with backoff: 429-rate, 500/502/503/504/529, network blips
  | 'terminal'          // fail fast, no retry: 401/403, bad key, quota/credit exhausted
  | 'malformed_request'  // 400 invalid_request (OUR payload) — route to history repair, never blind-retry
  | 'malformed_response' // provider streamed unparseable output (e.g. tool-call JSON) — retry the turn
  | 'context_overflow'   // prompt too long — force compaction then retry
  | 'unknown';           // unrecognized — surface, do not retry

export interface Classified {
  readonly class: FailureClass;
  readonly status?: number;
  /** Server-suggested wait from a Retry-After header, in ms (a FLOOR for backoff). */
  readonly retryAfterMs?: number;
  /** Whether a bounded retry-with-backoff is appropriate for this class. */
  readonly retryable: boolean;
}

function messageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; error?: { message?: unknown } };
    return String(e.message ?? e.error?.message ?? '');
  }
  return String(err ?? '');
}

function statusOf(err: unknown, msg: string): number | undefined {
  if (err && typeof err === 'object') {
    const e = err as { status?: unknown; statusCode?: unknown };
    const s = e.status ?? e.statusCode;
    if (typeof s === 'number') return s;
  }
  // Fall back to a leading/standalone HTTP code in the message (e.g. "429 {...}", "status 503").
  const m = msg.match(/\b(4\d\d|5\d\d)\b/);
  return m ? Number(m[1]) : undefined;
}

function retryAfterMsOf(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const headers = (err as { headers?: unknown }).headers;
  let raw: string | null | undefined;
  if (headers && typeof (headers as { get?: unknown }).get === 'function') {
    raw = (headers as { get(k: string): string | null }).get('retry-after');
  } else if (headers && typeof headers === 'object') {
    raw = (headers as Record<string, string | undefined>)['retry-after'];
  }
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(raw); // HTTP-date form
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : undefined;
}

// Patterns are matched case-insensitively against the error message body.
const QUOTA_RE = /quota|billing|credit balance|insufficient.{0,12}(funds|credit|balance)|prepayment|exceeded your current quota|out of credits/i;
const AUTH_RE = /\bapi key\b|authentication|unauthorized|invalid x-api-key|permission denied/i;
const OVERLOAD_RE = /overloaded|over capacity|temporarily unavailable|try again later|service unavailable/i;
const RATELIMIT_RE = /rate.?limit|too many requests|RESOURCE_EXHAUSTED/i;
const NETWORK_RE = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang ?up|network|fetch failed|terminated|aborted/i;
const CONTEXT_RE = /prompt is too long|maximum context length|context_length_exceeded|exceeds the maximum.{0,20}tokens|too many (input )?tokens/i;
const MALFORMED_RE = /invalid_request_error|tool_use ids|tool_call_id|messages\.\d+|unexpected.{0,20}(tool_result|role)|must be followed by/i;
// Client-side parse of the PROVIDER'S response — e.g. the SDK assembling streamed tool-call
// input_json that the model emitted malformed → a JS JSON.parse SyntaxError with NO HTTP status.
// Distinct from a malformed REQUEST (our 400). DeepSeek's Anthropic-compat endpoint is the common
// source. Phrases below are JSON.parse-specific (V8 + common shapes) and won't appear in API bodies.
const RESPONSE_PARSE_RE = /\bin JSON\b|is not valid JSON|Unexpected (?:token|end of JSON|non-whitespace)|Unterminated string/i;

/** Classify a raw provider/exec error into a recovery class. Engine-blind. */
export function classifyFailure(err: unknown): Classified {
  const msg = messageOf(err);
  const status = statusOf(err, msg);
  const retryAfterMs = retryAfterMsOf(err);

  // Quota/billing exhaustion is TERMINAL even though it often arrives as a 429 — retrying just
  // wastes the backoff budget then fails. Check the body before trusting the status code.
  if (QUOTA_RE.test(msg) || AUTH_RE.test(msg)) {
    return { class: 'terminal', status, retryable: false };
  }
  if (status === 401 || status === 403) {
    return { class: 'terminal', status, retryable: false };
  }

  // Context overflow → compaction, not retry-as-is.
  if (CONTEXT_RE.test(msg)) {
    return { class: 'context_overflow', status, retryable: false };
  }

  // Malformed request (the 2026-05-26 incident shape): 400 invalid_request, pairing errors.
  if (status === 400 || MALFORMED_RE.test(msg)) {
    return { class: 'malformed_request', status, retryable: false };
  }

  // Malformed RESPONSE — the provider emitted unparseable output and a client-side parse threw.
  // The request was fine and the history is clean, so a bounded re-issue of the SAME turn recovers it
  // (the model almost always returns valid JSON on retry). Matched by message pattern ALONE, NOT
  // status: any error carrying a real HTTP status (a 400 with a JSON-mentioning body → malformed_request;
  // a 5xx → transient) is already claimed by the status-based checks ABOVE, so by the time we get here a
  // JSON-parse message is a genuine response defect. (Status can't gate this anyway — statusOf scrapes any
  // 4xx/5xx digit from the text, so "…at position 453" would forge a status.) Without this the error
  // falls to `unknown` → non-retryable → a terminal turn that silently drops the reply the operator
  // already saw stream live (INCIDENT 2026-06-05).
  if (RESPONSE_PARSE_RE.test(msg)) {
    return { class: 'malformed_response', status, retryable: true };
  }

  // Transient: provider overload (529/503/500/502/504), rate-limit (429-rate), network blips.
  const transientStatus = status === 408 || status === 409 || status === 429 ||
    (typeof status === 'number' && status >= 500 && status <= 599);
  if (transientStatus || OVERLOAD_RE.test(msg) || RATELIMIT_RE.test(msg) || NETWORK_RE.test(msg)) {
    return { class: 'transient', status, retryAfterMs, retryable: true };
  }

  return { class: 'unknown', status, retryAfterMs, retryable: false };
}

/** True when the provider is overloaded (529/503/overloaded) — retry briefly but trip the breaker
 *  faster than for an ordinary rate-limit, since hammering an overloaded provider rarely helps. */
export function isOverload(c: Classified): boolean {
  return c.class === 'transient' && (c.status === 529 || c.status === 503 || c.status === 500 || c.status === 502 || c.status === 504);
}
