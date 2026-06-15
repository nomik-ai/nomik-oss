#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Linear OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'linear',
  displayName: 'Linear',
  authorizeUrlSubstring: 'linear.app',
  bannedMode: 'api_key',
  clientIdEnv: 'LINEAR_OAUTH_CLIENT_ID',
  clientSecretEnv: 'LINEAR_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
