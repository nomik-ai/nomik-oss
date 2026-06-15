// 🟦 OBSERVABILITY HELPER — Phase 3.5+ provider detection.
//
// A single engine module (claude, openaiCompat, gemini) can ride MANY providers
// because the SDKs accept an arbitrary baseURL. Examples:
//   claude.engine     → api.anthropic.com (canonical) · api.deepseek.com/anthropic
//                       (Anthropic-format compat) · custom org gateway
//   openaiCompat (codex/openai) → api.openai.com · localhost:11434/v1 (Ollama) ·
//                       host:8000/v1 (vLLM) · openrouter.ai/api · api.together.xyz ·
//                       api.groq.com · api.mistral.ai · api.fireworks.ai ·
//                       api.perplexity.ai · api.anyscale.com · api.deepseek.com (OpenAI-format)
//   gemini.engine     → generativelanguage.googleapis.com · *.googleapis.com (Vertex)
//
// So `engine` and `provider` are ORTHOGONAL dimensions on every analytics row.
// This module derives the canonical provider name from the baseURL the SDK is
// actually pointed at, so the Provider Health panel groups correctly regardless
// of which engine code is calling.

export type CanonicalProvider =
  | 'anthropic'
  | 'openai'
  | 'azure-openai'
  | 'google'
  | 'google-vertex'
  | 'deepseek'
  | 'openrouter'
  | 'together'
  | 'groq'
  | 'mistral'
  | 'fireworks'
  | 'perplexity'
  | 'anyscale'
  | 'cohere'
  | 'replicate'
  | 'cerebras'
  | 'deepinfra'
  | 'xai'
  | 'moonshot'
  | 'zai'
  | 'qwen'
  | 'self-hosted'
  | 'other';

// Hostname suffix → provider. Suffix match (not equality) so api.openai.com and
// api2.openai.com both resolve to 'openai'. Ordered most-specific-first because
// the first match wins.
const RULES: Array<{ pattern: RegExp; provider: CanonicalProvider }> = [
  // Anthropic ecosystem
  { pattern: /(^|\.)anthropic\.com$/i,                provider: 'anthropic' },
  // DeepSeek serves BOTH OpenAI and Anthropic compat at the same hostname
  { pattern: /(^|\.)deepseek\.com$/i,                 provider: 'deepseek' },
  // Azure-hosted OpenAI — distinct posture (regional, separate quota)
  { pattern: /\.openai\.azure\.com$/i,                provider: 'azure-openai' },
  { pattern: /\.cognitiveservices\.azure\.com$/i,     provider: 'azure-openai' },
  { pattern: /\.cognitive\.microsoft\.com$/i,         provider: 'azure-openai' },
  // OpenAI canonical
  { pattern: /(^|\.)openai\.com$/i,                   provider: 'openai' },
  // Google AI Studio (Gemini direct API)
  { pattern: /(^|\.)generativelanguage\.googleapis\.com$/i, provider: 'google' },
  // Vertex AI — same SDK, different posture
  { pattern: /-aiplatform\.googleapis\.com$/i,        provider: 'google-vertex' },
  { pattern: /\.aiplatform\.googleapis\.com$/i,       provider: 'google-vertex' },
  // Major aggregators / inference providers
  { pattern: /(^|\.)openrouter\.ai$/i,                provider: 'openrouter' },
  { pattern: /(^|\.)together\.xyz$/i,                 provider: 'together' },
  { pattern: /(^|\.)together\.ai$/i,                  provider: 'together' },
  { pattern: /(^|\.)groq\.com$/i,                     provider: 'groq' },
  { pattern: /(^|\.)mistral\.ai$/i,                   provider: 'mistral' },
  { pattern: /(^|\.)fireworks\.ai$/i,                 provider: 'fireworks' },
  { pattern: /(^|\.)perplexity\.ai$/i,                provider: 'perplexity' },
  { pattern: /(^|\.)anyscale\.com$/i,                 provider: 'anyscale' },
  { pattern: /(^|\.)cohere\.com$/i,                   provider: 'cohere' },
  { pattern: /(^|\.)replicate\.com$/i,                provider: 'replicate' },
  { pattern: /(^|\.)cerebras\.ai$/i,                  provider: 'cerebras' },
  // LLM-INTEGRATION-UNIFIED top-20 additions so the cost/health panel groups them
  // distinctly instead of bucketing to 'other'.
  { pattern: /(^|\.)deepinfra\.com$/i,                provider: 'deepinfra' },
  { pattern: /(^|\.)x\.ai$/i,                         provider: 'xai' },
  { pattern: /(^|\.)moonshot\.(ai|cn)$/i,             provider: 'moonshot' },
  { pattern: /(^|\.)z\.ai$/i,                         provider: 'zai' },
  // Alibaba DashScope (Qwen, OpenAI-compatible endpoint)
  { pattern: /(^|\.)aliyuncs\.com$/i,                 provider: 'qwen' },
];

// Hostnames that mean "the LLM runs locally / inside our perimeter". The
// codex/openai engine sets priced=false for these, which is the operational
// signal that there's no provider bill.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', 'host.docker.internal']);

export function detectProvider(baseURL: string | undefined | null): CanonicalProvider {
  if (!baseURL) return 'other';
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  if (LOCAL_HOSTS.has(host)) return 'self-hosted';
  // Docker / k8s in-cluster service hostnames: anything that doesn't have a
  // public TLD is operationally local.
  if (!host.includes('.')) return 'self-hosted';
  // .local / .internal / .lan / .home are RFC 6762 / RFC 8375 / common LAN tlds.
  if (/\.(local|internal|lan|home|svc|cluster\.local)$/i.test(host)) return 'self-hosted';

  for (const rule of RULES) {
    if (rule.pattern.test(host)) return rule.provider;
  }
  return 'other';
}

// Heuristic short label for the panel: 'us-east-1', 'eu-west', etc.
// Reads common region-indicator headers; returns undefined if not detectable.
export function detectRegionFromHeaders(headers: Record<string, string | undefined>): string | undefined {
  // Order most-specific to least-specific so we don't misclassify a CF-routed
  // request as the CF region when the upstream returned its own region.
  const candidates: Array<string | undefined> = [
    headers['anthropic-region'],          // hypothetical — Anthropic may ship this
    headers['x-anthropic-region'],
    headers['openai-region'],
    headers['x-openai-region'],
    headers['x-region'],                  // generic
    headers['x-served-by'],               // some gateways
    headers['x-amz-region'],              // Bedrock-fronted
    headers['x-azure-region'],            // Azure OpenAI
    headers['fly-region'],                // Fly.io
    headers['x-served-from'],
  ];
  for (const c of candidates) {
    if (c && typeof c === 'string') return c.trim().slice(0, 32);
  }
  // Last resort: Cloudflare's `cf-ray: <id>-<3-letter-airport-code>`.
  const cfRay = headers['cf-ray'];
  if (cfRay && typeof cfRay === 'string') {
    const m = cfRay.match(/-([A-Z]{3})$/);
    if (m) return `cf-${m[1].toLowerCase()}`;
  }
  return undefined;
}

// Read rate-limit headers in a provider-agnostic way. Returns the 4 fields the
// llm_call_event schema declares + a coverage signal so the engine knows
// whether to bother emitting them.
export interface RateLimitHeaders {
  requestsRemaining?: number;
  tokensRemaining?: number;
  requestsResetAfterSec?: number;
  tokensResetAfterSec?: number;
}

function parseIntOrUndef(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

// Convert an absolute reset-at (seconds since epoch) or duration to "seconds
// from now". Providers vary: Anthropic returns ISO timestamps or seconds;
// OpenAI returns "1s" / "6m0s" formats.
function parseResetAfter(v: string | undefined): number | undefined {
  if (!v) return undefined;
  // Pure integer seconds
  const asInt = Number.parseInt(v, 10);
  if (Number.isFinite(asInt) && /^\d+$/.test(v.trim())) return asInt;
  // OpenAI duration format: "Ns", "NmMs", "NhMmSs"
  const dur = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (dur) {
    const h = Number(dur[1] || 0);
    const m = Number(dur[2] || 0);
    const s = Number(dur[3] || 0);
    return Math.round(h * 3600 + m * 60 + s);
  }
  // ISO timestamp → seconds from now
  const t = Date.parse(v);
  if (Number.isFinite(t)) {
    const diff = Math.round((t - Date.now()) / 1000);
    return diff > 0 ? diff : 0;
  }
  return undefined;
}

export function extractRateLimitHeaders(headers: Record<string, string | undefined>): RateLimitHeaders {
  return {
    // Anthropic
    requestsRemaining:
      parseIntOrUndef(headers['anthropic-ratelimit-requests-remaining']) ??
      parseIntOrUndef(headers['x-ratelimit-remaining-requests']),     // OpenAI
    tokensRemaining:
      parseIntOrUndef(headers['anthropic-ratelimit-tokens-remaining']) ??
      parseIntOrUndef(headers['x-ratelimit-remaining-tokens']),       // OpenAI
    requestsResetAfterSec:
      parseResetAfter(headers['anthropic-ratelimit-requests-reset']) ??
      parseResetAfter(headers['x-ratelimit-reset-requests']),
    tokensResetAfterSec:
      parseResetAfter(headers['anthropic-ratelimit-tokens-reset']) ??
      parseResetAfter(headers['x-ratelimit-reset-tokens']),
  };
}

// Read the provider request id from a normalized headers map. Each provider
// has its own name — return whichever's present.
export function extractProviderRequestId(headers: Record<string, string | undefined>): string | undefined {
  return (
    headers['request-id'] ||                  // Anthropic
    headers['x-request-id'] ||                // OpenAI + many compat servers
    headers['x-goog-request-id'] ||           // Google
    headers['cf-ray'] ||                      // Cloudflare-fronted (fallback)
    undefined
  );
}

// Normalize an SDK-specific headers container into a lower-case keyed map.
// Anthropic SDK exposes `response._headers` (a Headers-like).
// OpenAI SDK: same.
// Both also accept callers wrapping the raw call with `.withResponse()` etc.
export function normalizeHeaders(raw: unknown): Record<string, string | undefined> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string | undefined> = {};
  // Headers-like with entries / forEach
  const maybeHeaders = raw as { forEach?: (cb: (v: string, k: string) => void) => void; entries?: () => IterableIterator<[string, string]> };
  if (typeof maybeHeaders.forEach === 'function') {
    maybeHeaders.forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  if (typeof maybeHeaders.entries === 'function') {
    for (const [k, v] of maybeHeaders.entries()) out[String(k).toLowerCase()] = String(v);
    return out;
  }
  // Plain object
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
    else if (Array.isArray(v) && typeof v[0] === 'string') out[k.toLowerCase()] = (v as string[]).join(', ');
  }
  return out;
}
