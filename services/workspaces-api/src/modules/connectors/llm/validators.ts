// WS-CONNECTORS-LLM — live test-call validators (D57: validate-on-write).
//
// One validator per (kind, authMode) pair. The connector's POST
// create-connection endpoint calls `validateLlmCredential()` before
// persisting; on failure → 412 `validation-failed` with the provider error
// inline + no DB row. On success → returns {tierDetected?} so the binding's
// `tier_detected` column gets stamped in the same flow.
//
// All HTTP calls have a hard 5s timeout (per D57). Network failures / 5xx
// → ok=false with reason='provider_unreachable' (NOT ok=true). Defensive:
// validation is the gate against bad keys; "we couldn't reach the provider"
// is not "the key is good."
//
// Phase 2 ships api_key mode for all three kinds. Other modes (subscription,
// wif, wif_admin_minted, vertex_wif) return `not_supported_yet` from this
// validator and the corresponding controller endpoint returns 501.

import type { AuthMethod, ConnectorKind } from '../types';
import { llmDescriptor } from './providers';
import { assertNotMetadataOrLoopback } from '../../web/ssrf';

export interface ValidateLlmCredentialOpts {
  kind: ConnectorKind;
  authMode: AuthMethod;
  /** Raw credential payload. Shape depends on (kind, authMode):
   *    api_key  →  { apiKey: string }
   *    subscription / wif / wif_admin_minted / vertex_wif → unsupported today  */
  payload: Record<string, unknown>;
}

export type ValidateLlmCredentialResult =
  | { ok: true; tierDetected?: string }
  | { ok: false; reason: ValidateLlmCredentialFailureReason; providerError?: string };

export type ValidateLlmCredentialFailureReason =
  | 'invalid_credential'          // provider returned 401/403 — wrong/expired/revoked key
  | 'provider_unreachable'        // timeout or network error
  | 'rate_limited'                // provider returned 429
  | 'unexpected_provider_status'  // 4xx/5xx that doesn't fit the above
  | 'blocked_base_url'            // editable baseURL targets a cloud-metadata/loopback address (SSRF)
  | 'not_supported_yet';          // (kind, authMode) pair has no validator yet

const TIMEOUT_MS = 5000;

/** Dispatch a validate call to the appropriate per-kind/mode implementation.
 *  The controller catches throws and surfaces them as 500 — every expected
 *  failure path returns a structured Result (no throws inside the validators). */
export async function validateLlmCredential(
  opts: ValidateLlmCredentialOpts,
): Promise<ValidateLlmCredentialResult> {
  if (opts.authMode !== 'api_key') {
    // Subscription / wif / vertex_wif / wif_admin_minted land in Phase 4/5.
    return { ok: false, reason: 'not_supported_yet' };
  }
  const apiKey = typeof opts.payload?.apiKey === 'string' ? opts.payload.apiKey : '';

  // Descriptor-driven dispatch: the provider's ENGINE decides the probe shape
  // (claude = Anthropic /v1/messages · gemini = AI Studio /models · everything
  // else = OpenAI-compatible /models). baseURL comes from the payload for
  // editable providers (azure_openai/self_hosted/custom_llm), else the descriptor
  // (fixed compat endpoint). This is how all 20 presets + custom validate with no
  // per-provider branch. The worker honors the same baseURL override.
  const desc = llmDescriptor(opts.kind);
  if (!desc) return { ok: false, reason: 'not_supported_yet' }; // non-LLM kind reached the LLM dispatcher
  const payloadBaseURL = typeof opts.payload?.baseURL === 'string' ? opts.payload.baseURL.trim() : '';
  // SSRF FLOOR — the editable baseURL is user-supplied + untrusted, and it's fetched at
  // connect-time AND every inference turn. Reject a cloud-metadata / loopback target here
  // (before validation + vaulting + the keyless self-hosted short-circuit below), so a
  // `http://169.254.169.254/...` baseURL can't steal cloud creds. RFC1918 stays allowed so
  // on-prem self-hosted endpoints keep working.
  if (payloadBaseURL) {
    try {
      await assertNotMetadataOrLoopback(payloadBaseURL);
    } catch {
      return { ok: false, reason: 'blocked_base_url', providerError: 'baseURL must not target a cloud-metadata or loopback address' };
    }
  }
  const baseURL = payloadBaseURL || desc.baseURL || undefined;
  const payloadEngine = typeof opts.payload?.engine === 'string' ? opts.payload.engine.trim() : '';
  const engine = payloadEngine || desc.engine;

  if (!apiKey) {
    // Local / self-hosted / custom may legitimately need no key, and a local URL
    // is unreachable from this service anyway → accept best-effort (the engine
    // fails loud at first inference call if the endpoint is actually wrong).
    if (opts.kind === 'self_hosted' || opts.kind === 'custom_llm') return { ok: true };
    return { ok: false, reason: 'invalid_credential' };
  }

  if (opts.kind === 'google' || engine === 'gemini') return validateGoogleApiKey(apiKey);
  if (engine === 'claude') return validateAnthropicApiKey(apiKey, baseURL);
  // codex / openai / openaiCompat — all OpenAI-format.
  return validateOpenAICompatApiKey(apiKey, baseURL);
}

// ── Anthropic: GET https://api.anthropic.com/v1/models ───────────────────
// Requires header `x-api-key` (NOT Authorization: Bearer) and
// `anthropic-version: 2023-06-01`. Tier detection from response headers if
// present; otherwise omitted.
async function validateAnthropicApiKey(apiKey: string, baseURL?: string): Promise<ValidateLlmCredentialResult> {
  try {
    // baseURL override (e.g. DeepSeek compat). Falls back to anthropic.com.
    const root = (baseURL ?? 'https://api.anthropic.com').replace(/\/$/, '');
    // For compat endpoints that don't implement /v1/models (e.g. DeepSeek's
    // /anthropic path is /v1/messages-only), use a minimal /v1/messages
    // probe with max_tokens=1 instead — every anthropic-compatible endpoint
    // implements messages.
    const isCompat = !!baseURL && !/api\.anthropic\.com/i.test(root);
    if (isCompat) {
      const probe = await fetch(`${root}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4-flash',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ok' }],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (probe.status === 401 || probe.status === 403) {
        return { ok: false, reason: 'invalid_credential', providerError: await readErr(probe) };
      }
      if (probe.status === 429) {
        return { ok: false, reason: 'rate_limited', providerError: await readErr(probe) };
      }
      // 200 / 400 (validation but auth ok) / 404 (model name wrong but auth ok) are all acceptable —
      // they confirm the apiKey is valid. Anything else is unexpected.
      if (probe.ok || probe.status === 400 || probe.status === 404) {
        return { ok: true };
      }
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(probe) };
    }
    const r = await fetch(`${root}/v1/models`, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) {
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    if (!r.ok) {
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    }
    // Anthropic doesn't expose tier in /v1/models response — leave undefined.
    return { ok: true };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── OpenAI-compatible: GET {baseURL}/models with Bearer auth ───────────────
// Serves OpenAI + every openai-compat cloud (Groq, OpenRouter, Together,
// Fireworks, DeepInfra, Mistral, xAI, Moonshot, Z.AI, Qwen, Perplexity, Azure,
// self-hosted, custom). baseURL defaults to api.openai.com/v1. 401/403 is the
// definitive bad-key signal; any other REACHABLE status (incl. 400/404 from
// providers without a /models route, e.g. Perplexity) confirms the key is
// usable — same leniency as the Anthropic-compat probe.
async function validateOpenAICompatApiKey(apiKey: string, baseURL?: string): Promise<ValidateLlmCredentialResult> {
  try {
    const root = (baseURL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    const r = await fetch(`${root}/models`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) {
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    // Reachable + authenticated (or no /models route) → key is usable.
    if (r.ok || r.status === 400 || r.status === 404 || r.status === 405) {
      return { ok: true };
    }
    return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── Google AI Studio: GET https://generativelanguage.googleapis.com/v1beta/models ──
// AI Studio keys go in the `key` query param (NOT a header) per Google docs.
// Tier is implicit "AI Studio" (vs. Vertex which uses different auth entirely).
async function validateGoogleApiKey(apiKey: string): Promise<ValidateLlmCredentialResult> {
  try {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
    url.searchParams.set('key', apiKey);
    const r = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      // Google's API-key auth returns 400 INVALID_ARGUMENT for bad keys
      // (not 401) — treat both as invalid_credential.
      return { ok: false, reason: 'invalid_credential', providerError: await readErr(r) };
    }
    if (r.status === 429) {
      return { ok: false, reason: 'rate_limited', providerError: await readErr(r) };
    }
    if (!r.ok) {
      return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(r) };
    }
    return { ok: true, tierDetected: 'AI Studio' };
  } catch (err) {
    return reasonFromError(err);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────

async function readErr(r: Response): Promise<string> {
  try {
    const txt = await r.text();
    return txt.slice(0, 300);
  } catch {
    return `HTTP ${r.status}`;
  }
}

function reasonFromError(err: unknown): ValidateLlmCredentialResult {
  // AbortSignal.timeout throws DOMException with name='TimeoutError'.
  // Network errors (ENOTFOUND / ECONNREFUSED) throw TypeError on fetch().
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return { ok: false, reason: 'provider_unreachable', providerError: 'timeout' };
  }
  return {
    ok: false,
    reason: 'provider_unreachable',
    providerError: err instanceof Error ? err.message : String(err),
  };
}
