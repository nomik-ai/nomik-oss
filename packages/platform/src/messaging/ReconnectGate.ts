// Process-wide concurrency bound on NATS connection open().
//
// Why: in production with 10k workspaces × 2 replicas, a NATS broker restart
// triggers up to 10k per-workspace connections trying to reconnect on roughly
// the same cadence. nats.js itself does the reconnect inside the existing
// NatsConnection, BUT every time a previously-evicted workspace's connection
// needs to be REOPENED (LRU eviction + re-access, or a server-side close
// that doesn't trigger auto-reconnect), the pool's `open()` issues a NEW
// `connect()`. Without a gate, one runtime-api process can issue thousands of
// handshakes/sec at a recovering broker, holding its CPU and starving
// recovery for everyone.
//
// The gate is a simple counting semaphore: at most NATS_POOL_REOPEN_CONCURRENCY
// async `connect()` calls in flight at once across the entire process. The
// default is 128 — enough to drain a 10k-workspace backlog in <2 minutes
// while staying well under typical NATS broker handshake budgets (5-10k/sec).
//
// Usage (in each NATS pool):
//   const release = await gate.acquire();
//   try {
//     const nc = await connect({ ... });
//   } finally {
//     release();
//   }

import { getNatsPoolConfig } from '../config/poolConfig';

/** Returned from `acquire()`. MUST be called exactly once when the gated work
 *  completes (success or failure), in a `finally`. Idempotent — calling twice
 *  is a no-op (the gate decrements only on the first call). */
export type ReleaseToken = () => void;

class Semaphore {
  private inFlight = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<ReleaseToken> {
    if (this.inFlight < this.max) {
      this.inFlight += 1;
      return this.makeRelease();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.inFlight += 1;
    return this.makeRelease();
  }

  private makeRelease(): ReleaseToken {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      const next = this.waiters.shift();
      if (next) next();
    };
  }

  /** Snapshot for /health/nats + tests. */
  stats(): { inFlight: number; waiting: number; max: number } {
    return { inFlight: this.inFlight, waiting: this.waiters.length, max: this.max };
  }
}

// Module-level singleton. The cap is locked at first import — env changes at
// runtime don't reshape an existing gate. (Pool envs are boot-time anyway.)
let singleton: Semaphore | null = null;

function getGate(): Semaphore {
  if (!singleton) {
    singleton = new Semaphore(getNatsPoolConfig().poolReopenConcurrency);
  }
  return singleton;
}

/** Reserve a slot before issuing `connect()`. Returns a token that MUST be
 *  invoked in a `finally` so the slot is released whether the connect
 *  succeeded, threw, or was cancelled. */
export function acquireNatsConnectSlot(): Promise<ReleaseToken> {
  return getGate().acquire();
}

/** Inspection helper for /health/nats and tests. */
export function natsConnectGateStats(): { inFlight: number; waiting: number; max: number } {
  return getGate().stats();
}

/** Test-only — discard the singleton so a test can drive a fresh gate with
 *  a different cap. NOT exported from the package root; tests reach in. */
export function __resetNatsConnectGate(): void {
  singleton = null;
}
