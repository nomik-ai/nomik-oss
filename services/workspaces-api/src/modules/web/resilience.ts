// Fleet-scale reliability (AGNOSTIC-WEB-TOOLS-SPEC.md §8): per-host token bucket (politeness — one
// bucket per target host, not global), per-host circuit breaker (one dead domain can't starve the
// pool), and jittered backoff on retryable failures. In-memory — correct for the current
// single-instance workspaces-api; Redis-distributed buckets are the documented scale-up.
import { WebError } from './types';
import { appEnv } from '../../infrastructure/config/environment';

interface Bucket { tokens: number; last: number }
interface Breaker { failures: number; openUntil: number }

const RATE_PER_SEC = appEnv.web.hostRatePerSec; // ~2 req/s/host default
const BURST = appEnv.web.hostBurst;
const BREAK_THRESHOLD = 5;
const BREAK_COOLDOWN_MS = 30_000;

const buckets = new Map<string, Bucket>();
const breakers = new Map<string, Breaker>();

function takeToken(host: string): boolean {
  const now = Date.now();
  const b = buckets.get(host) ?? { tokens: BURST, last: now };
  b.tokens = Math.min(BURST, b.tokens + ((now - b.last) / 1000) * RATE_PER_SEC);
  b.last = now;
  if (b.tokens < 1) { buckets.set(host, b); return false; }
  b.tokens -= 1;
  buckets.set(host, b);
  return true;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Compose token-bucket + circuit-breaker + jittered retry around an outbound call to `host`. */
export async function withHost<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const br = breakers.get(host);
  if (br && br.openUntil > Date.now()) {
    throw new WebError('host_circuit_open', `Host ${host} temporarily unavailable (circuit open)`, 503);
  }
  // Politeness wait: up to ~2s for a token, else shed load.
  for (let i = 0; i < 8 && !takeToken(host); i++) await sleep(250);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await fn();
      breakers.delete(host); // success resets the breaker
      return out;
    } catch (err) {
      lastErr = err;
      const status = (err as { status?: number }).status ?? 0;
      const retryable = status === 0 || status === 429 || (status >= 500 && status < 600);
      if (!retryable) break;
      await sleep(300 * 2 ** attempt + Math.floor(Math.random() * 200)); // exponential + jitter
    }
  }
  const b = breakers.get(host) ?? { failures: 0, openUntil: 0 };
  b.failures += 1;
  if (b.failures >= BREAK_THRESHOLD) b.openUntil = Date.now() + BREAK_COOLDOWN_MS;
  breakers.set(host, b);
  throw lastErr;
}
