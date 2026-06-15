#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Intercom OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'intercom',
  displayName: 'Intercom',
  authorizeUrlSubstring: 'app.intercom.com',
  bannedMode: 'api_key',
  clientIdEnv: 'INTERCOM_OAUTH_CLIENT_ID',
  clientSecretEnv: 'INTERCOM_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
