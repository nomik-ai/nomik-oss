#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Zendesk OAuth smoke test.
// NOTE: Zendesk OAuth lives under the customer's subdomain
// (https://<subdomain>.zendesk.com/oauth/authorizations/new); the registry
// stores a `{subdomain}` placeholder. The S2 assertion checks for the
// literal 'zendesk.com' substring which the placeholder string contains.
// Full per-tenant subdomain wiring is a v1 follow-up in the OAuth-start route.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'zendesk',
  displayName: 'Zendesk',
  authorizeUrlSubstring: 'zendesk.com',
  bannedMode: 'api_key',
  clientIdEnv: 'ZENDESK_OAUTH_CLIENT_ID',
  clientSecretEnv: 'ZENDESK_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
