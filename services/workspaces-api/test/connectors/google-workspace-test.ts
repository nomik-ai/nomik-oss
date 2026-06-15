#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Google Workspace OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'google_workspace',
  displayName: 'Google Workspace',
  authorizeUrlSubstring: 'accounts.google.com',
  bannedMode: 'api_key',
  clientIdEnv: 'GOOGLE_WORKSPACE_OAUTH_CLIENT_ID',
  clientSecretEnv: 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
