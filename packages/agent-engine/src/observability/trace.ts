// Fail-safe, dependency-free tracing for the shared engine package.
//
// Extracted from agent-runtime/shared/sentryTrace.ts (same lazy-require pattern, same fail-safe
// doctrine): @sentry/node is LAZY-REQUIREd via Function-eval so esbuild/tsup never sees a static
// dep. A host that ships @sentry/node (agent-worker) gets real spans + exception capture; a host
// that doesn't (nomik-local) silently no-ops. The package therefore has ZERO Sentry dependency —
// tracing is decided by what's installed in the host's node_modules, exactly like before the move.
//
// FAIL-SAFE doctrine (mirrors packages/platform/src/observability/sentry.ts): a Sentry SDK fault
// must NEVER halt the wrapped operation — tool dispatch and hook firing are the agent's whole
// capability surface. Body errors re-throw; Sentry errors degrade to un-traced execution.

/** Structural shape of a Sentry span passed to startSpan's callback. Engine code calls
 *  `.setAttribute()` and `.setStatus()` inside the callback; if Sentry throws, the body
 *  receives a NOOP_SPAN so those calls don't crash. */
export interface SpanLike {
  setAttribute(name: string, value: unknown): void;
  setStatus(status: { code: string | number; message?: string }): void;
}

export const NOOP_SPAN: SpanLike = {
  setAttribute() { /* */ },
  setStatus() { /* */ },
};

// Minimal structural slice of @sentry/node the engine package uses.
interface SentryLike {
  startSpan<T>(
    opts: { name: string; op?: string; attributes?: Record<string, unknown> },
    fn: (span: SpanLike) => T,
  ): T;
  captureException(err: unknown, ctx?: Record<string, unknown>): void;
}

function loadSentry(): SentryLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const req = new Function('return require')() as NodeRequire;
    return req('@sentry/node') as SentryLike;
  } catch {
    return null;
  }
}

const Sentry: SentryLike | null = loadSentry();

/** The lazy-loaded Sentry module, or null when the host doesn't ship it. Call-sites use
 *  `sentry()?.captureException(...)` inside their own try/catch (the pre-move pattern). */
export function sentry(): SentryLike | null {
  return Sentry;
}

/** Fail-safe wrapper around `Sentry.startSpan`. Body receives a real span when Sentry is
 *  installed + healthy; NOOP_SPAN otherwise. `bodyRan` distinguishes "Sentry threw before the
 *  body ran" (degrade to un-traced) from "the body itself threw" (re-throw the caller's
 *  contract) — never double-executes the body. */
export async function safeStartSpan<T>(
  opts: { name: string; op?: string; attributes?: Record<string, unknown> },
  body: (span: SpanLike) => Promise<T>,
): Promise<T> {
  if (!Sentry) return body(NOOP_SPAN);
  let bodyRan = false;
  const wrapped = async (span: SpanLike): Promise<T> => {
    bodyRan = true;
    return body(span);
  };
  try {
    return await Sentry.startSpan(opts, wrapped);
  } catch (err) {
    if (bodyRan) throw err; // body's own error — re-throw the caller's contract
    void err;
    return body(NOOP_SPAN); // Sentry failed before body ran — degrade to un-traced
  }
}
