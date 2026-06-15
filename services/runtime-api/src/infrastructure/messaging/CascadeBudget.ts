// 🟡 INFRASTRUCTURE LAYER — per-workspace agent→agent fan-out budget (MESSAGING-DELIVERY-AUDIT §F2).
//
// Bounds runaway agent↔agent cascades (A @mentions B → B @mentions A → …) to `max()` deliveries per
// rolling window, PER workspace. Lazy time-windowed token bucket: no background timer, and — crucially
// — no cross-tenant counter. The prior implementation was a single process-global field on the
// singleton gateway, reset by a 60s `setInterval`; one busy workspace could exhaust it and silently
// starve every other tenant's @mention/thread delivery for up to a minute.
//
// Extracted as a unit so the budget algebra is testable in isolation (CascadeBudget-test.ts) and the
// gateway just calls spend(). Clamps so an over-ask (n > remaining) never drives the bucket negative.

export class CascadeBudget {
  private readonly buckets = new Map<string, { remaining: number; resetAt: number }>();

  /**
   * @param max       budget per window — a FUNCTION so it's re-read on each refill (a live
   *                  `AGENT_CASCADE_BUDGET` env retune still applies, preserving the old
   *                  setInterval's tunability).
   * @param windowMs  refill window (default 60s).
   * @param now       clock injection point (tests pass a fake; production uses Date.now).
   */
  constructor(
    private readonly max: () => number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Spend up to `n` from `wsId`'s budget; returns how many were granted (0 = exhausted this window).
   *  Lazily (re)initialises the bucket when absent or the window has elapsed. */
  spend(wsId: string, n: number): number {
    const t = this.now();
    let b = this.buckets.get(wsId);
    if (!b || t >= b.resetAt) {
      b = { remaining: this.max(), resetAt: t + this.windowMs };
      this.buckets.set(wsId, b);
    }
    const granted = Math.min(Math.max(0, n), b.remaining);
    b.remaining -= granted;
    return granted;
  }
}
