// 🟡 INFRASTRUCTURE — shared Sentry init + NATS trace propagation.
//
// Extract from services/runtime-api/src/instrument.ts (which now re-exports
// initSentry() from this module — P0.5.3). The PII regex, scrubEvent /
// scrubBreadcrumb helpers, and `enableLogs:true` config are verbatim from
// that file; the new additions for the platform extract are:
//   - envFromHost(): D-OBS-19 + D-OBS-31 — throws on production without DSN,
//     throws on SENTRY_ENV outside development|staging|production
//   - perEnvKnobs(env): D-OBS-32 — table-driven sample rates per env tag
//   - canonical tracesSampler(): §4.4 from the spec (1.0 for gen_ai./agent./
//     oracle./hire./spawn/sandbox/reconciler, 0.01 for /health|/ready)
//   - withNatsTrace(msg, name, body): T2 — subscriber wrap that continues
//     trace from the NATS envelope's `sentry-trace` + `baggage` headers
//   - currentTraceHeaders(existing?) + jsPublishWithTrace(): D-OBS-21 +
//     D-OBS-38 — publisher helpers that inject the current active span's
//     trace context into outbound MsgHdrs
//
// Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 P0.5.2 (D-OBS-14, -19,
// -21, -31, -32). Sister spec docs/specs/AGENT-RUNTIME/SENTRY-INTEGRATION.md
// is the canonical reference for the agent-worker side.

import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { headers as natsHeaders } from 'nats';

/** Re-export of Sentry.setupExpressErrorHandler — mounted in each backend's
 *  setupErrorHandling() ABOVE the existing 4-arg JSON error handler. Per
 *  S4 + D-OBS-23: AFTER routes, BEFORE the service's own error handler.
 *
 *  Re-exporting from platform spares the 4 backends a direct @sentry/node
 *  import — type-only Logger sat behind allowTypeImports, but
 *  setupExpressErrorHandler is a value import that would also need adding
 *  @sentry/node to each service's package.json. */
export const setupExpressErrorHandler = Sentry.setupExpressErrorHandler;

/** Re-export of Sentry.captureException — used at the 2 P0.4 body-dump
 *  sites that became P1.5 capture sites (D-OBS-7 + D-OBS-22 in
 *  OBSERVABILITY-AND-LOG-HYGIENE.md). Same package-boundary rationale as
 *  setupExpressErrorHandler. */
export const captureException = Sentry.captureException;

/** Re-export of Sentry.captureMessage — for tagged-level alerts (e.g.,
 *  reconciler rollback warnings) where there's no JS Error to throw. */
export const captureMessage = Sentry.captureMessage;

// ─── PII scrubbing (verbatim from runtime-api/instrument.ts:13-14) ─────────

const SECRET_PATTERN = /(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|vault:\/\/[^\s"']+|Bearer[ \t]+[A-Za-z0-9._~+/=-]+|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,}|gh[ousr]_[A-Za-z0-9]{30,}|xox[bopas]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
const SECRET_KEY = /(key|token|secret|auth|credential|password|cookie|nats_creds|dsn)/i;

function scrubString(s: unknown): unknown {
  return typeof s === 'string' ? s.replace(SECRET_PATTERN, '[REDACTED]') : s;
}

function walk(value: unknown): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map(walk);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) =>
        SECRET_KEY.test(k) ? [k, '[REDACTED]'] : [k, walk(v)],
      ),
    );
  }
  return value;
}

function scrubEvent<E extends Sentry.ErrorEvent>(event: E): E {
  if (event.message) event.message = scrubString(event.message) as string;
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.value) ex.value = scrubString(ex.value) as string;
      const frames = ex.stacktrace?.frames;
      if (frames) {
        for (const f of frames) {
          if (f.vars) f.vars = walk(f.vars) as Record<string, unknown>;
          if (f.pre_context) f.pre_context = f.pre_context.map((s) => scrubString(s) as string);
          if (f.context_line) f.context_line = scrubString(f.context_line) as string;
          if (f.post_context) f.post_context = f.post_context.map((s) => scrubString(s) as string);
        }
      }
    }
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      message: scrubString(b.message) as string | undefined,
      data: walk(b.data) as Record<string, unknown> | undefined,
    }));
  }
  if (event.extra) event.extra = walk(event.extra) as Record<string, unknown>;
  if (event.contexts) event.contexts = walk(event.contexts) as typeof event.contexts;
  if (event.request) event.request = walk(event.request) as typeof event.request;
  if (event.user) event.user = walk(event.user) as typeof event.user;
  if (event.tags) {
    event.tags = Object.fromEntries(
      Object.entries(event.tags).map(([k, v]) => [k, typeof v === 'string' ? (scrubString(v) as string) : v]),
    ) as typeof event.tags;
  }
  return event;
}

function scrubBreadcrumb(b: Sentry.Breadcrumb): Sentry.Breadcrumb {
  return {
    ...b,
    message: scrubString(b.message) as string | undefined,
    data: walk(b.data) as Record<string, unknown> | undefined,
  };
}

// ─── Env scoping (D-OBS-19 + D-OBS-31) ─────────────────────────────────────

type SentryEnv = 'development' | 'staging' | 'production';

/** Resolve SENTRY_ENV with strict enum check + production-mode DSN gate.
 *  D-OBS-19: throw on production without DSN. D-OBS-31: throw on any value
 *  other than {development, staging, production} on a deployed host. */
function envFromHost(): { env: SentryEnv; dsn: string | undefined } {
  const raw = process.env.SENTRY_ENV;
  const dsn = process.env.SENTRY_DSN;
  if (raw === undefined) {
    // Local dev / CI: behave as `development`. The D-OBS-31 hard throw fires
    // only when SENTRY_ENV is *explicitly set to a non-enum value*; an unset
    // var on a workstation is normal.
    return { env: 'development', dsn };
  }
  if (raw !== 'development' && raw !== 'staging' && raw !== 'production') {
    throw new Error(
      `SENTRY_ENV must be one of development|staging|production (got '${raw}'). ` +
      `See docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §D-OBS-31.`,
    );
  }
  if ((raw === 'production' || raw === 'staging') && !dsn) {
    throw new Error(
      `SENTRY_DSN required when SENTRY_ENV=${raw}. ` +
      `Set it via Coolify env injection (deploy.sh inject_env). See ` +
      `docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §D-OBS-19.`,
    );
  }
  return { env: raw, dsn };
}

// ─── Per-env sampling matrix (D-OBS-32) ────────────────────────────────────

interface PerEnvKnobs {
  tracesSampleRate: number;
  profilesSampleRate: number;
  replaysSessionSampleRate: number;
  hashTenantIds: boolean;
}

const ENV_KNOBS: Record<SentryEnv, PerEnvKnobs> = {
  development: { tracesSampleRate: 1.0, profilesSampleRate: 1.0, replaysSessionSampleRate: 1.0, hashTenantIds: false },
  staging:     { tracesSampleRate: 0.3, profilesSampleRate: 0.5, replaysSessionSampleRate: 0.2, hashTenantIds: false },
  production:  { tracesSampleRate: 0.1, profilesSampleRate: 0.1, replaysSessionSampleRate: 0.05, hashTenantIds: false },
};

// ─── Canonical tracesSampler (§4.4) ────────────────────────────────────────

function buildTracesSampler(baseline: number): NonNullable<Sentry.NodeOptions['tracesSampler']> {
  return ({ name, attributes, parentSampled, inheritOrSampleWith }) => {
    if (parentSampled !== undefined) return parentSampled;
    const op = attributes?.['sentry.op'] as string | undefined;
    const path = (attributes?.['http.target'] as string) ?? '';
    // The hot path — every span, full visibility, cost-attributable
    if (op?.startsWith('gen_ai.') || op?.startsWith('agent.')) return 1.0;
    if (/oracle\.|hire\.|spawn|sandbox|reconciler/.test(name ?? '')) return 1.0;
    // The noise — sample at 1%
    if (path.startsWith('/health') || path.startsWith('/ready')) return 0.01;
    return inheritOrSampleWith(baseline);
  };
}

// ─── Public surface ───────────────────────────────────────────────────────

export interface InitSentryOptions {
  /** Service name — tagged on every event. Required so a multi-service stream
   *  is filterable by source. */
  service: string;
  /** Override the tracesSampleRate baseline (§4.4 default uses env table). */
  baselineTracesSampleRate?: number;
}

/** Initialize Sentry for a backend service. No-op when SENTRY_DSN is unset
 *  AND SENTRY_ENV is unset or development — local dev + CI keep running
 *  without a Sentry config. Throws on misconfigured production/staging
 *  hosts (D-OBS-19, D-OBS-31). */
export function initSentry(opts: InitSentryOptions): void {
  const { env, dsn } = envFromHost();
  if (!dsn) return; // dev + CI no-op

  const knobs = ENV_KNOBS[env];

  // Error-only by default. Sentry is touched on exceptions/failures, not on a
  // continuous stream of performance transactions. Tracing stays OFF unless an
  // operator opts back in per-env via SENTRY_TRACES_SAMPLE_RATE > 0 (or a service
  // passes baselineTracesSampleRate) — no redeploy needed to dial it up. The
  // ENV_KNOBS tracesSampleRate column is now only the suggested re-enable value;
  // `sampleRate: 1.0` below still ships every error regardless.
  const baseline = opts.baselineTracesSampleRate ?? Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0');
  const tracingEnabled = baseline > 0;

  // Profiling integration is opt-in — `nodeProfilingIntegration()` runs the v8
  // CPU profiler on every sampled trace (~3-7ms added per sampled request,
  // holds GC-relevant references). Useful when actively investigating a CPU
  // hotspot; pure tax otherwise. Set SENTRY_PROFILING_ENABLED=1 to turn back on.
  // It can only ever fire when tracing is also on (no sampled trace → no profile).
  const profilingEnabled = process.env.SENTRY_PROFILING_ENABLED === '1' && tracingEnabled;

  Sentry.init({
    dsn,
    release: process.env.SENTRY_RELEASE,
    environment: env,
    sampleRate: 1.0,
    // Tracing off → omit the sampler and pin tracesSampleRate to 0 (no
    // performance transactions reach Sentry). When an operator dials it back up,
    // the canonical hot-path sampler (gen_ai./agent. at 1.0, /health|/ready at
    // 1%) governs on top of the baseline.
    ...(tracingEnabled
      ? { tracesSampler: buildTracesSampler(baseline) }
      : { tracesSampleRate: 0 }),
    // Profile only when explicitly enabled AND tracing is on. Defaults to 0 so
    // an env-level flip is enough to disable without redeploying.
    profilesSampleRate: profilingEnabled ? knobs.profilesSampleRate : 0,
    integrations: profilingEnabled ? [nodeProfilingIntegration()] : [],
    // `enableLogs: true` was forwarding every winston line as a Sentry log
    // event — at 50+ activity events/s during streaming, this saturated the
    // outbound Sentry connection and added 100-500µs serialization per call.
    // Structured logs go to stdout (the platform logger already JSON-formats)
    // and to the host log driver. Sentry's value here is exceptions + traces +
    // spans; logs were a duplicate fire-hose with terrible cost/value.
    enableLogs: false,
    // 50 was the v6 default; 200 is overkill — every PG query / HTTP call /
    // console line goes into the ring, dropped breadcrumbs are rare.
    maxBreadcrumbs: 50,
    initialScope: {
      tags: {
        service: opts.service,
        runtimeSemver: process.env.RUNTIME_SEMVER ?? '0.0.0',
        runtimeGitSha: process.env.RUNTIME_GIT_SHA ?? 'unknown',
      },
    },
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  });
}

// ─── NATS trace propagation (T2, D-OBS-21, D-OBS-38) ───────────────────────

// We type the wrap helpers against a minimal `MsgHdrsLike` so callers don't
// have to import nats's MsgHdrs class just to use the trace-propagation
// helpers. The platform package DOES depend on nats (see package.json) and
// jsPublishWithTrace constructs a real MsgHdrs internally via natsHeaders()
// — the shim attempt was dropped after it crashed every publish that needed
// auto-injected headers (nats's publish() calls headers.encode() on the wire).
interface MsgHdrsLike {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
}

interface MsgLike {
  subject: string;
  headers?: MsgHdrsLike;
}

interface JsPublishLike {
  publish(subject: string, payload: Uint8Array, opts?: { headers?: MsgHdrsLike; [k: string]: unknown }): Promise<unknown>;
}

/** Wrap a JetStream / core-NATS subscriber's per-message body in a
 *  Sentry trace continued from the envelope's `sentry-trace` + `baggage`
 *  headers. Use at every `for await (const msg of sub)` loop body.
 *
 *  FAIL-SAFE: a Sentry SDK failure (bad trace data, internal exception,
 *  initialization race) must NEVER block message handling. If the trace
 *  wrappers throw BEFORE body runs, we degrade to running `body()` un-traced
 *  + report the SDK fault to Sentry so it's visible. Errors thrown FROM body()
 *  still propagate (a `bodyRan` flag distinguishes the two cases so we don't
 *  double-execute body on body's own error). A propagated Sentry failure on
 *  a hot subscriber would silently halt the queue — far worse than losing
 *  trace context on a few messages. */
export async function withNatsTrace<T>(
  msg: MsgLike,
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  let sentryTrace: string | undefined;
  let baggage: string | undefined;
  try {
    sentryTrace = msg.headers?.get('sentry-trace');
    baggage = msg.headers?.get('baggage');
  } catch { /* msg.headers shape varies across NATS SDK versions — never block */ }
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
    if (bodyRan) throw err;  // body's own error — re-throw the caller's contract
    // Sentry setup failed before body ever ran. Report the SDK fault then run
    // body un-traced. No double-execution risk: bodyRan is false here.
    try { Sentry.captureException(err, { tags: { fail_safe: 'withNatsTrace' } }); } catch { /* never escalate from a fail-safe path */ }
    return body();
  }
}

/** Extend a MsgHdrs object with the current active span's trace context.
 *  Generic over the input type so callers passing a real `nats.MsgHdrs`
 *  get the same `MsgHdrs` back (TS won't reject it on `publish`'s opts).
 *  Pass an existing headers object when the caller has one for other
 *  reasons (auth tokens, idempotency keys, etc.); `currentTraceHeaders(h)`
 *  extends h rather than dropping its entries.
 *
 *  FAIL-SAFE: if `Sentry.getTraceData()` throws (SDK fault), return the input
 *  headers unchanged. Losing trace context on a publish is acceptable; failing
 *  the publish because Sentry blew up is not. */
export function currentTraceHeaders<T extends MsgHdrsLike>(existing: T): T {
  try {
    const td = Sentry.getTraceData();
    if (td['sentry-trace']) existing.set('sentry-trace', td['sentry-trace']);
    if (td.baggage) existing.set('baggage', td.baggage);
  } catch { /* SDK fault — return headers unchanged */ }
  return existing;
}

/** Convenience publisher wrapper: builds + injects the trace headers, then
 *  publishes. Use at every js.publish() / nc.publish() site that doesn't
 *  already build a headers object.
 *
 *  Callers that DO build their own headers should call
 *  `currentTraceHeaders(h)` on `h` before passing it to `.publish()`.
 *
 *  FAIL-SAFE: if Sentry's trace-getter throws (SDK fault), publish without
 *  trace headers. Losing trace correlation on a publish is acceptable;
 *  failing the publish because Sentry blew up is not. */
export async function jsPublishWithTrace(
  js: JsPublishLike,
  subject: string,
  payload: Uint8Array,
  opts: { headers?: MsgHdrsLike; [k: string]: unknown } = {},
): Promise<unknown> {
  let headers = opts.headers;
  if (!headers) {
    // Lazy-construct via the @sentry/node trace-getter. If no active span,
    // getTraceData() returns empty strings and the consumer's withNatsTrace
    // starts a fresh trace — same behavior as no headers at all.
    let td: ReturnType<typeof Sentry.getTraceData> | undefined;
    try { td = Sentry.getTraceData(); } catch { td = undefined; /* SDK fault → publish un-traced */ }
    if (!td || (!td['sentry-trace'] && !td.baggage)) {
      // No trace to carry (or Sentry threw) — publish as-is, no headers needed.
      return js.publish(subject, payload, opts);
    }
    // Caller didn't pass headers but we have trace context to inject. Use
    // the REAL nats.headers() factory — a structural shim was tried initially
    // but nats's publish() calls `headers.encode()` internally to serialize
    // onto the wire, and the shim had no encode method. That made every
    // jsPublishWithTrace-without-headers call crash with
    // "hdrs.encode is not a function" the moment Sentry had a trace active,
    // silently killing inbox publishes (e.g. ApprovalNotifier resolves).
    const trace = td['sentry-trace'];
    const baggage = td.baggage;
    const real = natsHeaders();
    if (trace) real.set('sentry-trace', trace);
    if (baggage) real.set('baggage', baggage);
    headers = real;
  } else {
    headers = currentTraceHeaders(headers);  // already fail-safe internally
  }
  return js.publish(subject, payload, { ...opts, headers });
}
