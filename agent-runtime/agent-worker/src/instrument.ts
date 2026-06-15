// Sentry preload — runs BEFORE any line of agent-worker.ts via `node --require ./dist/instrument.cjs`.
//
// WHY THE SEPARATE BUNDLE: tsup configures `agent-worker.cjs` with `noExternal: [/.*/]`, which inlines
// every module into one file. `@sentry/node` and the AI SDK integrations rely on `require-in-the-middle`
// to patch http/pg/redis/@anthropic-ai/sdk/openai/@google/genai etc. at module-load time — inlined
// modules never pass through Node's `require()`, so the hooks have nothing to patch and instrumentation
// silently no-ops. Refs: opentelemetry-js#2708, sentry-javascript#12009. So Sentry + OpenTelemetry +
// AI SDKs all stay EXTERNAL (see tsup.config.ts) and ship as a separate node_modules subtree at
// /app/agent-worker/node_modules/.
//
// No-op when `SENTRY_DSN` is unset — local dev + CI continue to work with zero Sentry config.

import * as Sentry from '@sentry/node';

// SANDBOX-MEMORY-DIET P4 verification line. Prints to stdout BEFORE Sentry.init so it's visible
// in `docker logs` even if Sentry never initializes. Confirms NODE_OPTIONS reached this process
// + V8 heap_size_limit reflects the cap (default ~75% of cgroup; with --max-old-space-size=96
// it should be ~96+new+ro ≈ 130 MiB-ish). Single line at boot — cheap.
try {
  const v8 = require('v8') as typeof import('v8');
  const stats = v8.getHeapStatistics();
  const limitMiB = Math.round(stats.heap_size_limit / 1024 / 1024);
  // eslint-disable-next-line no-console
  console.log(`[INSTRUMENT] NODE_OPTIONS="${process.env.NODE_OPTIONS ?? ''}" v8.heap_size_limit=${limitMiB}MiB execArgv=${JSON.stringify(process.execArgv)}`);
} catch { /* */ }

// SANDBOX-MEMORY-DIET P3 (2026-05-30): lazy-require the native CPU profiler addon. The 35-
// prebuild .node binaries weigh 3.7 MiB on disk and ~5-8 MiB resident when loaded. Profiling
// now defaults OFF (SENTRY_PROFILE_SAMPLE_RATE unset → 0) — the native addon still mmaps even
// when no profile fires, so gating the require() behind a rate>0 check keeps the addon off
// entirely by default, with the call returning undefined so the integrations list filters it
// out. Operators opt in per-env by setting SENTRY_PROFILE_SAMPLE_RATE > 0.
function loadProfilingIntegration() {
  const rate = Number(process.env.SENTRY_PROFILE_SAMPLE_RATE ?? '0');
  if (!(rate > 0)) return undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('@sentry/profiling-node') as typeof import('@sentry/profiling-node');
    return mod.nodeProfilingIntegration();
  } catch {
    return undefined;
  }
}

// Secret-shaped string patterns. NON-GREEDY where possible. `[ \t]+` not `\s+` so Bearer doesn't
// over-capture across newlines in stack traces. Patterns cover (in order):
//   • Anthropic API keys
//   • OpenAI-style API keys (sk-…, sk-proj-…, sk-svcacct-…)
//   • Vault refs (internal secret pointers)
//   • Bearer tokens (one line only, no \n)
//   • GitHub Personal Access Tokens (classic ghp_ + fine-grained github_pat_)
//   • GitHub OAuth (gho_) / app (ghu_, ghs_, ghr_)
//   • Slack tokens (xoxb-, xoxp-, xoxa-, xoxr-, xoxs-)
//   • AWS Access Key IDs
//   • JWTs (3-segment base64url)
const SECRET_PATTERN = /(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|vault:\/\/[^\s"']+|Bearer[ \t]+[A-Za-z0-9._~+/=-]+|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,}|gh[ousr]_[A-Za-z0-9]{30,}|xox[bopas]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

// Secret-shaped KEY NAMES — case-insensitive substring match catches camelCase variants
// (apiKey/authToken/sessionCookie/etc.) AND snake_case (nats_creds/api_key/auth_token/etc.).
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

export function scrubEvent<E extends Sentry.ErrorEvent>(event: E): E {
  if (event.message) event.message = scrubString(event.message) as string;
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.value) ex.value = scrubString(ex.value) as string;
      // Stacktrace frames carry local-vars (localVariablesIntegration) + source-line context
      // (contextLines integration) — both DEFAULT-ON in @sentry/node. A leaked secret in a
      // local var or a literal in source code surfaces here. Walk every field.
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
  // event.request — HTTP integration (default-on) auto-captures URL/headers/body. Authorization
  // headers + sk-… in query strings come through raw. Walk the whole object.
  if (event.request) event.request = walk(event.request) as typeof event.request;
  // event.user — auto-set by some integrations. Scrub for leaked emails / tokens.
  if (event.user) event.user = walk(event.user) as typeof event.user;
  // event.tags — user code can setTag(...) with secret values. Walk values; key names are
  // intentionally readable (they're indexed for search).
  if (event.tags) {
    event.tags = Object.fromEntries(
      Object.entries(event.tags).map(([k, v]) => [k, typeof v === 'string' ? (scrubString(v) as string) : v]),
    ) as typeof event.tags;
  }
  return event;
}

export function scrubBreadcrumb(b: Sentry.Breadcrumb): Sentry.Breadcrumb {
  return {
    ...b,
    message: scrubString(b.message) as string | undefined,
    data: walk(b.data) as Record<string, unknown> | undefined,
  };
}

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    release: process.env.SENTRY_RELEASE,
    // D-OBS-31 — no `?? 'dev'` fallback. SENTRY_ENV must be set explicitly
    // to development|staging|production on every deployed sandbox (Coolify
    // env injection via deploy.sh inject_env in P0.5.5). Unset on a local
    // workstation falls through to undefined, which Sentry maps to 'production'
    // by default — fine for dev since the DSN gate above (the outer `if (dsn)`)
    // already no-ops there.
    environment: process.env.SENTRY_ENV,
    sampleRate: 1.0,

    // Error-only by default. With SENTRY_TRACES_SAMPLE_RATE unset (or 0) the sampler
    // returns 0 for everything — no gen_ai/agent/tool transactions, no baseline spans,
    // just exceptions. Set SENTRY_TRACES_SAMPLE_RATE > 0 to dial performance tracing
    // back up, at which point the AI hot paths return 1.0 (the AI Agents dashboard
    // depends on that) and everything else inherits the baseline.
    tracesSampler: ({ attributes, parentSampled, inheritOrSampleWith }) => {
      if (parentSampled !== undefined) return parentSampled;
      const baseline = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? '0');
      if (!(baseline > 0)) return 0;
      const op = (attributes?.['sentry.op'] as string | undefined) ?? '';
      if (op.startsWith('gen_ai.') || op.startsWith('agent.') || op.startsWith('tool.')) return 1.0;
      return inheritOrSampleWith(baseline);
    },

    // Required for Sentry Conversations + streaming-response detection in the AI integrations.
    streamGenAiSpans: true,

    // OFF: forwarding every worker.log() line to Sentry Logs is a continuous envelope
    // stream — the opposite of "touch Sentry only on failure", and at 50+ activity
    // events/s during streaming it saturated the outbound connection. Structured logs
    // already go to stdout (captured by docker/Coolify); Sentry carries exceptions.
    // Re-enable only if you specifically need Sentry Logs/metrics search.
    enableLogs: false,

    // SANDBOX-MEMORY-DIET P3 (2026-05-30): default is 100, was bumped to 200 historically. The
    // ring buffer is small but every breadcrumb's `data` field is `walk()`ed on every captured
    // exception — keeping 100 is enough context for any real trace. Reverting to the default.
    maxBreadcrumbs: 100,

    // Continuous profiling — session-level gate (not per-transaction). Defaults OFF (0):
    // a profile can only fire on a sampled trace, and tracing is error-only by default,
    // so profiling stays dark until an operator sets SENTRY_PROFILE_SAMPLE_RATE > 0.
    // Native CPU profiler via @sentry/profiling-node; <5% CPU overhead per Sentry docs.
    // P3: when SENTRY_PROFILE_SAMPLE_RATE=0 the require is also skipped, so the native
    // addon never mmaps.
    profileLifecycle: 'trace',
    profileSessionSampleRate: Number(process.env.SENTRY_PROFILE_SAMPLE_RATE ?? '0'),

    // SANDBOX-MEMORY-DIET P3 (2026-05-30): defaultIntegrations:false + explicit list. The
    // additive form `(defaults) => [...defaults, ...]` eager-loaded all 25 @opentelemetry/
    // instrumentation-* packages installed at /app/agent-worker/node_modules/@opentelemetry/
    // (amqplib/connect/dataloader/fs/generic-pool/graphql/hapi/http/kafkajs/knex/koa/lru-memoizer/
    // mongodb/mongoose/mysql/mysql2/pg/tedious + core/api). The sandbox uses NONE of those targets
    // — only the AI SDKs + outbound HTTP. Cutting the load list to what's actually consumed saves
    // ~15-25 MiB RSS per Sentry GitHub measurements + community reports.
    //
    // Kept (in order of importance):
    //   - httpIntegration: outbound HTTP tracing for SDK calls (Anthropic/OpenAI/Google endpoints)
    //   - consoleIntegration: captures console.* output as breadcrumbs (the worker's log() also
    //     writes via console.log, so this is a backup capture path)
    //   - onUncaughtException/onUnhandledRejection: terminal-error capture (load-bearing)
    //   - contextLines: stack-frame source context (helps post-mortem on uncaught errors)
    //   - localVariables: stack-frame locals (scrubbed by `beforeSend`)
    //   - linkedErrors: chained Error causes
    //   - anthropicAI/openAI/googleGenAI: gen_ai.* span emission (the AI Agents dashboard
    //     depends on these for 1.0 sampling); recordInputs/recordOutputs OFF per PII contract.
    //   - nodeProfilingIntegration: gated by SENTRY_PROFILE_SAMPLE_RATE>0 above.
    defaultIntegrations: false,
    integrations: (() => {
      const profiling = loadProfilingIntegration();
      return [
        Sentry.httpIntegration(),
        Sentry.consoleIntegration(),
        Sentry.onUncaughtExceptionIntegration(),
        Sentry.onUnhandledRejectionIntegration(),
        Sentry.contextLinesIntegration(),
        Sentry.localVariablesIntegration(),
        Sentry.linkedErrorsIntegration(),
        Sentry.anthropicAIIntegration({ recordInputs: false, recordOutputs: false }),
        Sentry.openAIIntegration({ recordInputs: false, recordOutputs: false }),
        Sentry.googleGenAIIntegration({ recordInputs: false, recordOutputs: false }),
        ...(profiling ? [profiling] : []),
      ];
    })(),

    initialScope: {
      tags: {
        agentId: process.env.AGENT_ID ?? 'unknown',
        workspaceId: process.env.WORKSPACE_ID ?? 'unknown',
        engine: process.env.AGENT_ENGINE ?? 'claude',
        model: process.env.AGENT_MODEL ?? process.env.ANTHROPIC_MODEL ?? 'unknown',
        sandboxId: process.env.SANDBOX_ID ?? 'unknown',
        runtimeSemver: process.env.AGENT_RUNTIME_SEMVER ?? '0.0.0',
        runtimeGitSha: process.env.AGENT_RUNTIME_GIT_SHA ?? 'unknown',
      },
    },

    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  });
}
