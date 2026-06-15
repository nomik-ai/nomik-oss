// WS-CONNECTORS-LLM — sub-path public surface.
//
// LLM connectors (Anthropic / OpenAI / Google) registered alongside the WS4
// Phase 1 OAuth connectors (Stripe / Slack / GitHub) via the parent
// registry.ts. Per-mode credential validators (api_key paste flow) live in
// `./validators.ts`. Per-mode derivers (one-shot setup flows that produce a
// persistable artifact — admin-key mint today; WIF setups later) live in
// their own files and self-register at module import via
// `registerDeriver(...)`.
//
// LEAN note: each connector definition is ~10 lines (kind/displayName/
// authModes/emits). The bulk of LLM-specific logic lives in validators.ts
// + the per-deriver files. Keeping the connector definitions thin keeps
// the parent registry honest about what's truly per-kind metadata vs.
// per-mode runtime behavior.

import { registerDeriver } from '../credentialDerivers';
import { openaiAdminMintDeriver } from './openaiAdminMint';
import { anthropicWifSetupDeriver } from './anthropicWifSetup';
import { vertexWifSetupDeriver } from './vertexWifSetup';

// Side-effecting registration at import time. Adding a new deriver = one
// import + one registerDeriver() call here; no other touch points in the
// controller or routes. The pattern is validated by the 3rd registration
// (Vertex WIF — Phase 5c) — three distinct protocols (HTTP Admin API,
// RFC 7523 jwt-bearer, RFC 8693 token-exchange + GCP SA impersonation)
// all riding the same dispatch surface.
registerDeriver(openaiAdminMintDeriver);
registerDeriver(anthropicWifSetupDeriver);
registerDeriver(vertexWifSetupDeriver);

export { anthropic } from './anthropic';
export { openai } from './openai';
export { google } from './google';
export { deepseek } from './deepseek';
export {
  LLM_PROVIDERS,
  LLM_PROVIDER_KINDS,
  isLlmKind,
  llmDescriptor,
  defaultModelFor,
  buildLlmConnector,
  type LlmProviderDescriptor,
  type LlmModelOption,
  type LlmEngine,
} from './providers';
export {
  validateLlmCredential,
  type ValidateLlmCredentialOpts,
  type ValidateLlmCredentialResult,
  type ValidateLlmCredentialFailureReason,
} from './validators';
export { openaiAdminMintDeriver, type OpenaiAdminMintInput, type OpenaiAdminMintPayload } from './openaiAdminMint';
export { anthropicWifSetupDeriver, type AnthropicWifSetupInput, type AnthropicWifSetupPayload } from './anthropicWifSetup';
export { vertexWifSetupDeriver, type VertexWifSetupInput, type VertexWifSetupPayload } from './vertexWifSetup';
