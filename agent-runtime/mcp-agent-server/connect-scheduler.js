// Connect scheduler — full-jitter exponential backoff for the squad MCP server's initial NATS
// connect. Plain JS so tests run under the same node --test harness as widgets.js and
// connectors-registry.js (no TS build step in the CI gate).
//
// Why this exists: the prior boot code did ONE connect attempt and gave up on any throw (e.g.
// broker over its per-account connection cap, NATS_CREDS rejected). The error was swallowed by a
// silent logger (stdout is the MCP protocol channel, so `this.logger` is intentionally a no-op).
// Every subsequent tool call short-circuited with "Transport unavailable; retry shortly." for the
// rest of the agent's life — even after the broker recovered. This scheduler keeps trying until
// it either connects or is cancelled, and surfaces every state change so callers can render real
// signal instead of a silent content string.
//
// Backoff: full jitter, base 1s, cap 30s. Matches the AWS Architecture Blog recommendation for
// retrying transient infrastructure faults — bounded tail latency vs deterministic exponential,
// no thundering herd on coincident broker restarts.

'use strict';

const BASE_MS = 1_000;
const CAP_MS = 30_000;

/** Full-jitter backoff (AWS): random in [0, min(cap, base * 2^(attempt-1))).
 *  attempt is 1-based — attempt=1 returns a delay for the wait AFTER the first failure. */
function backoffMs(attempt, random) {
  const rnd = random || Math.random;
  const exp = Math.min(CAP_MS, BASE_MS * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.floor(rnd() * exp);
}

class ConnectScheduler {
  constructor(hooks) {
    this.cancelled = false;
    this.state = { status: 'pending', attempt: 0, lastError: null, nextRetryAt: null };
    this.hooks = {
      onState: hooks.onState,
      sleep: hooks.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: hooks.now || Date.now,
      random: hooks.random || Math.random,
    };
  }

  getState() {
    return this.state;
  }

  /** Mark this scheduler dead. In-flight `runUntilConnected` will return undefined on next loop. */
  cancel() {
    this.cancelled = true;
  }

  /** Drop to 'closed' — called when an established connection finally dies. */
  markClosed() {
    this._transition({
      status: 'closed',
      attempt: this.state.attempt,
      lastError: this.state.lastError,
      nextRetryAt: null,
    });
  }

  /** Retry `attempt()` with full-jitter backoff until it resolves or `cancel()` fires.
   *  Returns the resolved value, or undefined if cancelled before the first success. */
  async runUntilConnected(attempt) {
    while (!this.cancelled) {
      const n = this.state.attempt + 1;
      this._transition({
        status: 'pending',
        attempt: n,
        lastError: this.state.lastError,
        nextRetryAt: null,
      });
      try {
        const value = await attempt();
        if (this.cancelled) return undefined;
        this._transition({ status: 'connected', attempt: n, lastError: null, nextRetryAt: null });
        return value;
      } catch (err) {
        if (this.cancelled) return undefined;
        const msg = err instanceof Error ? err.message : String(err);
        const delay = backoffMs(n, this.hooks.random);
        this._transition({
          status: 'pending',
          attempt: n,
          lastError: msg,
          nextRetryAt: this.hooks.now() + delay,
        });
        await this.hooks.sleep(delay);
      }
    }
    return undefined;
  }

  _transition(next) {
    this.state = next;
    try {
      this.hooks.onState(next);
    } catch {
      // Hook throws must never wedge the scheduler — telemetry is best-effort.
    }
  }
}

/** Render a tool-gate refusal message describing why transport is down + when to retry. Pulled
 *  out so the same string format is used in production and asserted in tests. */
function transportUnavailableMessage(state, now) {
  const clock = now || Date.now;
  const waitMs = state.nextRetryAt == null ? 0 : Math.max(0, state.nextRetryAt - clock());
  const waitS = Math.ceil(waitMs / 1000);
  const reason = state.lastError || 'connect in progress';
  return `Transport unavailable (status=${state.status}, attempt=${state.attempt}, lastError=${reason}). Retry in ~${waitS}s.`;
}

module.exports = {
  ConnectScheduler,
  backoffMs,
  transportUnavailableMessage,
};
