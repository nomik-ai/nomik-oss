#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Salesforce OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'salesforce',
  displayName: 'Salesforce',
  authorizeUrlSubstring: 'salesforce.com',
  bannedMode: 'api_key',
  clientIdEnv: 'SALESFORCE_OAUTH_CLIENT_ID',
  clientSecretEnv: 'SALESFORCE_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
