// Engine-blind retry + circuit breaker — D-HEAL-7/8, AGENT-RESILIENCE-AND-SELF-HEALING.md §5 (P5).
//
// Wraps each engine's provider call (`client.*.create`). Transient failures (429-rate, 5xx, 529,
// network) retry with FULL JITTER backoff, honoring a Retry-After floor; terminal / malformed /
// context-overflow / unknown are thrown straight through (the wrong strategy per class is a bug —
// blind-retrying a 400 just re-fails, retrying a quota-exhausted 429 wastes the budget). A per
// (engine, model) circuit breaker fast-fails when a provider is repeatedly failing so a retry storm
// can't burn budget against a down provider (529 rates climbed all through 2025).
//
// NO model/provider failover (operator decision 2026-05-26): on sustained overload we escalate
// honestly to chat and end the turn — the breaker just stops the hammering.

import { classifyFailure, isOverload, type Classified } from './classifyFailure';

export const RETRY_BASE_MS = 1000;
export const RETRY_CAP_MS = 30_000;
export const MAX_ATTEMPTS = 4;          // total tries for a transient call (1 initial + 3 retries)
export const BREAKER_THRESHOLD = 5;     // consecutive provider failures before the breaker opens
export const BREAKER_OVERLOAD_THRESHOLD = 3; // overload (529/503) trips it faster — retrying rarely helps
export const BREAKER_COOLDOWN_MS = 60_000;

/** Marker error thrown when the breaker is open — friendlyError() in the worker maps it to a clear
 *  "provider temporarily unavailable, try again shortly" chat line. */
export class CircuitOpenError extends Error {
  constructor(key: string) {
    super(`circuit_open: provider "${key}" is temporarily unavailable (too many recent failures) — backing off`);
    this.name = 'CircuitOpenError';
  }
}

/** Full-jitter backoff: random in [0, min(cap, base·2^attempt)). Spreads retries so clients don't
 *  synchronize into a thundering herd. `attempt` is 0-based. */
export function fullJitter(attempt: number, base = RETRY_BASE_MS, cap = RETRY_CAP_MS, rand: () => number = Math.random): number {
  const ceiling = Math.min(cap, base * 2 ** attempt);
  return Math.floor(rand() * ceiling);
}

type BreakerState = 'closed' | 'open' | 'half_open';

export class CircuitBreaker {
  private state: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;
  constructor(
    private readonly threshold = BREAKER_THRESHOLD,
    private readonly cooldownMs = BREAKER_COOLDOWN_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether a request may proceed. Transitions open → half_open after the cooldown (one probe). */
  canRequest(): boolean {
    if (this.state === 'open') {
      if (this.now() - this.openedAt >= this.cooldownMs) {
        this.state = 'half_open';
        return true;
      }
      return false;
    }
    return true; // closed or half_open (probe)
  }

  recordSuccess(): void {
    this.state = 'closed';
    this.failures = 0;
  }

  /** Record a provider failure. A failed half_open probe re-opens immediately; otherwise we open
   *  once consecutive failures reach the threshold. `overload` (529/503) trips the lower threshold. */
  recordFailure(overload = false): void {
    if (this.state === 'half_open') {
      this.trip();
      return;
    }
    this.failures += 1;
    const limit = overload ? Math.min(BREAKER_OVERLOAD_THRESHOLD, this.threshold) : this.threshold;
    if (this.failures >= limit) this.trip();
  }

  private trip(): void {
    this.state = 'open';
    this.openedAt = this.now();
  }

  get current(): BreakerState { return this.state; }
}

const breakers = new Map<string, CircuitBreaker>();
/** Process-global breaker per (engine, model) so a Sonnet outage doesn't block Haiku, and all
 *  sessions in the worker share one provider-health view. */
export function getBreaker(key: string): CircuitBreaker {
  let b = breakers.get(key);
  if (!b) { b = new CircuitBreaker(); breakers.set(key, b); }
  return b;
}

export interface RetryOpts {
  /** Breaker key — `${engine}:${model}`. Omit to skip the breaker (e.g. sub-agents / tests). */
  breakerKey?: string;
  maxAttempts?: number;
  /** Called before each backoff sleep — lets the engine count retries for turn_result telemetry. */
  onRetry?: (attempt: number, delayMs: number, c: Classified) => void;
  /** TEST SEAMS. */
  sleep?: (ms: number) => Promise<void>;
  rand?: () => number;
  breaker?: CircuitBreaker; // inject directly in tests (bypasses the global registry)
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run `fn` with transient-failure retry + circuit breaking. Returns fn's result, or throws the last
 *  error (terminal/malformed/exhausted) / CircuitOpenError for the engine's catch to surface. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const breaker = opts.breaker ?? (opts.breakerKey ? getBreaker(opts.breakerKey) : undefined);
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const sleep = opts.sleep ?? realSleep;
  const rand = opts.rand;

  if (breaker && !breaker.canRequest()) throw new CircuitOpenError(opts.breakerKey ?? 'provider');

  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const r = await fn();
      breaker?.recordSuccess();
      return r;
    } catch (err) {
      lastErr = err;
      const c = classifyFailure(err);
      if (!c.retryable) throw err; // terminal / malformed_request / context_overflow / unknown
      breaker?.recordFailure(isOverload(c));
      const isLast = attempt === maxAttempts - 1;
      if (isLast || (breaker && !breaker.canRequest())) throw err;
      const delay = Math.max(c.retryAfterMs ?? 0, fullJitter(attempt, RETRY_BASE_MS, RETRY_CAP_MS, rand));
      opts.onRetry?.(attempt, delay, c);
      await sleep(delay);
    }
  }
  throw lastErr; // unreachable (loop throws on the last attempt) — satisfies the type checker
}
