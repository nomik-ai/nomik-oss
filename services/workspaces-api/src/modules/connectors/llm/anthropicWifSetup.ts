// WS-CONNECTORS-LLM Phase 5b — Anthropic Workload Identity Federation setup.
//
// Second concrete CredentialDeriver (after OpenAI admin-key mint). Validates
// the abstraction: the controller's generic `POST /:kind/derive` endpoint
// dispatches here purely on (kind='anthropic', authMode='wif') with zero
// new controller code — exactly what "the third caller is the LEAN
// justification" was for.
//
// What this deriver does (lean): VALIDATES the config shape + stores it in
// the vault. It does NOT do a test token exchange at setup time — that's
// the runtime's job at session-create (AnthropicWifExchanger). Setup is a
// one-shot config write; the first session that uses the binding will
// fail loud if the federation rule is misconfigured.
//
// Why no setup-time test exchange:
//   • Cleaner failure surface — runtime exchange errors carry richer
//     context (session id, agent id) than a stand-alone setup-time test.
//   • Keeps the deriver O(1) DB work — no network ping, no flaky setup.
//   • Operators who want a sanity check can run any fleet agent immediately
//     after setup; failure is visible within seconds.
//
// What the runtime DOES with this config (AnthropicWifExchanger at runtime-
// api): at every session-create:
//   1. Loads this payload from the vault (precedence walk picks 'wif' over
//      'api_key' when both exist).
//   2. Signs an RFC 7523 assertion JWT with iss/sub/aud from this config.
//   3. POSTs to https://api.anthropic.com/v1/oauth/token with
//      grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer + the assertion.
//   4. Gets back a short-lived sk-ant-oat01-… (~1 hour validity).
//   5. Injects as ANTHROPIC_API_KEY into the container env.
//
// The customer's responsibility (one-time, on the Anthropic side):
//   • Create a federation rule in their Anthropic org.
//   • Configure the rule's expected issuer = the URL they pass in
//     `issuerUrl` here (Nomik's accounts-api / JWKS host).
//   • Configure the rule's expected audience = the URL they pass in
//     `audience` here (typically 'https://api.anthropic.com/v1/oauth/token').
//   • Configure the rule's subject predicate to match the workspace_id
//     (the runtime stamps subject=workspace_id when minting).
//   • Note the resulting rule's id — passed here as `federationRuleId` for
//     audit / display in the binding's tier label.

import type { CredentialDeriver } from '../credentialDerivers';
import appConfig from '@config/environment';

export interface AnthropicWifSetupInput {
  /** Customer-side reference (Anthropic federation rule id). Stored for
   *  audit + surfaced in the Integrations Index. Not required by the
   *  runtime exchange itself (Anthropic dispatches by iss/sub/aud). */
  federationRuleId: string;
  /** `iss` claim the runtime will mint into the assertion. MUST match the
   *  federation rule's expected issuer. Defaults to Nomik's accounts-api
   *  base URL — the customer typically configures the rule against that
   *  URL's JWKS endpoint. */
  issuerUrl?: string;
  /** `aud` claim the runtime will mint into the assertion. Typical value
   *  is the provider's token endpoint URL. */
  audience?: string;
}

export interface AnthropicWifSetupPayload extends Record<string, unknown> {
  federationRuleId: string;
  issuerUrl: string;
  audience: string;
}

const DEFAULT_ISSUER_URL = appConfig.publicIssuerUrl;
const DEFAULT_AUDIENCE = 'https://api.anthropic.com/v1/oauth/token';

export const anthropicWifSetupDeriver: CredentialDeriver<
  AnthropicWifSetupInput,
  AnthropicWifSetupPayload
> = {
  kind: 'anthropic',
  authMode: 'wif',

  async derive(input, _ctx) {
    if (!input || typeof input !== 'object') {
      return { ok: false, reason: 'invalid_input' };
    }
    const ruleId = typeof input.federationRuleId === 'string' ? input.federationRuleId.trim() : '';
    if (!ruleId) {
      return { ok: false, reason: 'invalid_input', providerError: 'federationRuleId is required' };
    }
    const issuerUrl = (typeof input.issuerUrl === 'string' && input.issuerUrl.trim()) || DEFAULT_ISSUER_URL;
    const audience = (typeof input.audience === 'string' && input.audience.trim()) || DEFAULT_AUDIENCE;

    // No network. Validate the shape, return the config. The runtime
    // exchange handles all the "does this actually work" questions.
    return {
      ok: true,
      payload: { federationRuleId: ruleId, issuerUrl, audience },
      tierDetected: `Federation: ${ruleId}`,
    };
  },
};
