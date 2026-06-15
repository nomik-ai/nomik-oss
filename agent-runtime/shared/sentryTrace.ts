// Shared trace-propagation helpers for the in-container runtime.
//
// agent-worker + mcp-agent-server bundle to CJS via tsup. agent-worker has
// @sentry/node as a direct dep; mcp-agent-server doesn't (it runs as a
// short-lived subprocess invoked by agent-worker's MCP client). Rather
// than duplicate Sentry trace plumbing in each, share the helpers here.
//
// @sentry/node is LAZY-REQUIREd so this module loads fine in mcp-agent-server
// (where it's a no-op — `getTraceData()` returns empty, helpers bail to raw
// publish/yield). agent-worker gets real trace propagation. When the spec's
// follow-up adds Sentry init to mcp-agent-server too, both halves activate.
//
// Same structural contract as packages/platform/src/observability/sentry.ts
// (withNatsTrace + currentTraceHeaders + jsPublishWithTrace). Per
// docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 P1.5c + P1.8 (D-OBS-21 + D-OBS-38).

// nats is lazy-required via Function-eval to defeat esbuild's static dep
// analysis (same pattern this file uses for @sentry/node below). Both
// consumer packages (agent-worker, mcp-agent-server) declare nats as a
// runtime dep, so the require resolves at runtime from each bundle's own
// node_modules. The static import alternative would force a `nats` entry
// in agent-runtime/package.json that doesn't belong there (the root is a
// pnpm-workspace meta package, not a runtime consumer).
function loadNatsHeaders(): (() => { get(n: string): string | undefined; set(n: string, v: string): void }) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const req = new Function('return require')() as NodeRequire;
    return (req('nats') as { headers: () => { get(n: string): string | undefined; set(n: string, v: string): void } }).headers;
  } catch {
    return null;
  }
}
const natsHeaders: ReturnType<typeof loadNatsHeaders> = loadNatsHeaders();

interface MsgHdrsLike {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
}

interface MsgLike {
  subject: string;
  headers?: MsgHdrsLike;
}

interface JsPublishLike {
  publish(
    subject: string,
    payload: Uint8Array,
    opts?: { headers?: MsgHdrsLike; [k: string]: unknown },
  ): Promise<unknown>;
}

// Minimal structural type — we don't depend on @sentry/node at compile time.
interface SentryLike {
  getTraceData(): { 'sentry-trace'?: string; baggage?: string };
  continueTrace<T>(ctx: { sentryTrace?: string; baggage?: string }, fn: () => T): T;
  startSpan<T>(
    opts: { name: string; op?: string; attributes?: Record<string, unknown> },
    fn: (span: SpanLike) => T,
  ): T;
  withIsolationScope<T>(fn: () => T): T;
}

/** Structural shape of a Sentry span passed to startSpan's callback. Worker
 *  code calls `.setAttribute()` and `.setStatus()` inside the callback; if
 *  Sentry fails, we feed it a no-op stub so those calls don't throw. */
export interface SpanLike {
  setAttribute(name: string, value: unknown): void;
  setStatus(status: { code: string | number; message?: string }): void;
}

const NOOP_SPAN: SpanLike = {
  setAttribute() { /* */ },
  setStatus() { /* */ },
};

// Use Function constructor to defeat esbuild's static dep analysis. Pure
// runtime require. agent-worker resolves @sentry/node from its node_modules;
// mcp-agent-server (no dep) catches and falls back to no-ops.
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

/** Continue trace from the NATS envelope's `sentry-trace` + `baggage`
 *  headers into a per-message Sentry span. Wrap every subscriber loop body.
 *
 *  FAIL-SAFE (mirrors packages/platform/src/observability/sentry.ts): trace
 *  everything when Sentry is loaded + healthy; if Sentry isn't installed OR
 *  its SDK throws, run `body()` un-traced. A Sentry fault on a hot agent-
 *  worker subscriber would silently halt the inbox — far worse than losing
 *  trace context on a few messages. `bodyRan` flag distinguishes "Sentry
 *  threw before body" (run body un-traced) from "body itself threw"
 *  (re-throw the caller's contract). */
export async function withNatsTrace<T>(
  msg: MsgLike,
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  if (!Sentry) return body();
  let sentryTrace: string | undefined;
  let baggage: string | undefined;
  try {
    sentryTrace = msg.headers?.get('sentry-trace');
    baggage = msg.headers?.get('baggage');
  } catch { /* NATS SDK header shape quirks — never block */ }
  let bodyRan = false;
  const wrappedBody = async (): Promise<T> => {
    bodyRan = true;
    return body();
  };
  try {
    return await Sentry.continueTrace({ sentryTrace, baggage }, () =>
      Sentry.startSpan(
        {
          name,
          op: 'queue.process',
          attributes: {
            'messaging.system': 'nats',
            'messaging.destination.name': msg.subject,
          },
        },
        wrappedBody,
      ),
    );
  } catch (err) {
    if (bodyRan) throw err;  // body's own error — re-throw
    // Sentry setup failed before body ever ran. Run body un-traced. Don't try
    // to captureException here — in the sandbox container a Sentry fault that
    // throws on startSpan is likely to throw on captureException too; we'd
    // recurse. Best-effort logged via the swallow in the wrapper.
    void err;
    return body();
  }
}

/** Inject the current active span's trace context into a MsgHdrs instance.
 *  Generic over the input type so callers passing a real `nats.MsgHdrs`
 *  get the same `MsgHdrs` back.
 *
 *  FAIL-SAFE: returns input unchanged when Sentry isn't installed OR
 *  `getTraceData()` throws. Losing trace context on a publish is acceptable;
 *  failing the publish because Sentry blew up is not. */
export function currentTraceHeaders<T extends MsgHdrsLike>(existing: T): T {
  if (!Sentry) return existing;
  try {
    const td = Sentry.getTraceData();
    if (td['sentry-trace']) existing.set('sentry-trace', td['sentry-trace']);
    if (td.baggage) existing.set('baggage', td.baggage);
  } catch { /* SDK fault — return headers unchanged */ }
  return existing;
}

/** Convenience JetStream-publisher wrapper: bails to raw publish when
 *  there's no active span (or Sentry isn't installed), otherwise injects
 *  the trace context.
 *
 *  FAIL-SAFE: if Sentry's trace-getter throws, publish without trace headers
 *  rather than failing the publish. */
export async function jsPublishWithTrace(
  js: JsPublishLike,
  subject: string,
  payload: Uint8Array,
  opts: { headers?: MsgHdrsLike; [k: string]: unknown } = {},
): Promise<unknown> {
  if (!Sentry) return js.publish(subject, payload, opts);
  let headers = opts.headers;
  if (!headers) {
    let td: { 'sentry-trace'?: string; baggage?: string } | undefined;
    try { td = Sentry.getTraceData(); } catch { td = undefined; /* SDK fault → publish un-traced */ }
    if (!td || (!td['sentry-trace'] && !td.baggage)) {
      return js.publish(subject, payload, opts);
    }
    // Use the REAL nats.headers() factory. A structural shim was tried first
    // but nats.js's publish() calls `headers.encode()` internally to serialize
    // onto the wire — the shim had no encode method, crashing every
    // jsPublishWithTrace-without-headers publish with "hdrs.encode is not a
    // function" the moment Sentry had a trace active. Mirrors the platform-
    // side fix in packages/platform/src/observability/sentry.ts. If nats
    // isn't loadable in this bundle (shouldn't happen — both consumers have
    // it — but defense in depth), publish un-traced.
    if (!natsHeaders) return js.publish(subject, payload, opts);
    const real = natsHeaders() as unknown as MsgHdrsLike;
    if (td['sentry-trace']) real.set('sentry-trace', td['sentry-trace']);
    if (td.baggage) real.set('baggage', td.baggage);
    headers = real;
  } else {
    headers = currentTraceHeaders(headers);  // already fail-safe internally
  }
  return js.publish(subject, payload, { ...opts, headers });
}

/** Fail-safe wrapper around `Sentry.startSpan`. Wrap every site that opens
 *  a root or child span (agent-session, tool.execute, etc.) so a Sentry SDK
 *  fault can never halt the wrapped operation. Body receives a real span when
 *  Sentry's healthy; a no-op stub (NOOP_SPAN) when it isn't. `bodyRan` flag
 *  ensures body's own errors propagate (re-thrown) without double-execution. */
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
    if (bodyRan) throw err;  // body's own error — re-throw the caller's contract
    void err;
    return body(NOOP_SPAN);  // Sentry failed before body ran — degrade to un-traced
  }
}

/** Fail-safe wrapper around `Sentry.withIsolationScope`. The agent-worker's
 *  per-session loop opens an isolation scope so parallel sessions don't bleed
 *  state. If the scope-open throws, run body() outside the scope rather than
 *  halt the session entirely. State-bleed risk between concurrent sessions on
 *  a Sentry fault is far less bad than every agent grinding to a halt. */
export async function safeWithIsolationScope<T>(body: () => Promise<T>): Promise<T> {
  if (!Sentry) return body();
  let bodyRan = false;
  const wrapped = async (): Promise<T> => {
    bodyRan = true;
    return body();
  };
  try {
    return await Sentry.withIsolationScope(wrapped);
  } catch (err) {
    if (bodyRan) throw err;
    void err;
    return body();
  }
}
