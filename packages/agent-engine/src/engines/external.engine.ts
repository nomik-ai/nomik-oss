// External-brain engine — next-UX P4 frame 22 (slice A2). An agent whose "brain" lives OUTSIDE the
// sandbox: the in-sandbox worker runs the SAME agentic tool loop (ToolRegistry + HookRegistry +
// in-process MCP + the gate) but its inference hop POSTs the OpenAI-chat-shaped {system, messages,
// tools} to a user-supplied HTTPS endpoint and reads back {text, tool_calls}. The platform runs the
// tool loop in-sandbox under the gate — so the external brain only ever *decides*, never *acts* with
// a Nomik credential. This is a thin config of `makeOpenAICompatEngine` (identical to openai.engine,
// the local hop) — the brain endpoint speaks the same OpenAI-compatible function-calling protocol.
//
// 🔒 SECURITY POSTURE (operator decision 2026-06-08 — Lane A brain-model, unauthenticated v1):
//   • NO outbound secret. The mig-211 binding has no secret column BY DESIGN (a locked invariant) —
//     the platform never sends its JWT / NATS / vault to the brain. The security story is
//     URL-secrecy + the SSRF egress fence (validated at bind-time AND re-validated at provision-time
//     in runtime-api, slice A3) + the no-credential-leak invariant (the payload is only the standard
//     {model, messages, tools} — the factory adds no Nomik secret). `apiKeyFallback` is a dummy the
//     unauthenticated endpoint ignores. Vaulted-HMAC outbound auth is a clean follow-on.
//   • COST — `priced:false` → cost_usd=0, mode='local' (COST_MODE=byo: the external brain bears its
//     own inference cost; token VOLUME still flows through as a metric).
//   • ENDPOINT — `requireBaseURL:true`: a missing EXTERNAL_AGENT_URL surfaces a clear per-turn error
//     instead of silently hitting api.openai.com.
//
// Config (injected by runtime-api provisioning, slice A3):
//   EXTERNAL_AGENT_URL — required. The brain's HTTPS endpoint (SSRF-fenced at bind + provision).
//   AGENT_MODEL        — optional model id forwarded in the request body (the brain may ignore it).

import { makeOpenAICompatEngine, type OpenAICompatConfig } from './openaiCompat';

// Exported so the security posture is a TESTED contract (test:external-engine-config), not a comment:
// requireBaseURL (no silent OpenAI fallback) · priced:false (BYO cost) · the EXTERNAL_AGENT_URL env ·
// the dummy apiKeyFallback (no real Nomik secret on the wire — the no-credential-leak invariant).
export const EXTERNAL_ENGINE_CONFIG: OpenAICompatConfig = {
  name: 'external',
  defaultModel: 'external',
  modelEnvVar: 'AGENT_MODEL',
  priced: false, // COST_MODE=byo — the external brain bills itself; mode='local', cost_usd=0
  baseURLEnvVar: 'EXTERNAL_AGENT_URL',
  requireBaseURL: true, // missing endpoint → clear per-turn error, never a silent fallback to OpenAI
  apiKeyFallback: 'external-no-key', // unauthenticated v1 — the endpoint ignores it; NOT a Nomik secret
};

const externalEngine = makeOpenAICompatEngine(EXTERNAL_ENGINE_CONFIG);

export default externalEngine;
