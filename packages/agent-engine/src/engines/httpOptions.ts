// LLM provider HTTP options — env-driven, shared across all engines.
//
// agent-runtime has no `@nomik/platform` dependency (it's bundled into the sandbox
// image; importing platform would pull pg/ioredis/express in + bloat it), so these
// are inlined — same approach as the agent-worker NATS knobs. Defaults are aligned
// to the SDK defaults (no behavior change on upgrade), but now an operator can tune
// them per .env, and a truly hung provider request is bounded instead of riding the
// SDK's implicit ceiling. Mirrors docs/specs/CONNECTION-POOLING.md philosophy.
//
// timeout: ms a single provider request may run before the SDK aborts it. 10 min
//   matches the SDKs' default; generous on purpose — extended-thinking + large
//   outputs legitimately take minutes. Lower it for a fleet that should fail fast.
// maxRetries: SDK-level retries on transient (429/5xx/network) errors. Stacks under
//   the engine's own circuit-breaker/withRetry layer (resilience/retry.ts).
export const LLM_REQUEST_TIMEOUT_MS = Number(process.env.LLM_REQUEST_TIMEOUT_MS || 600_000);
export const LLM_MAX_RETRIES = Number(process.env.LLM_MAX_RETRIES || 2);
