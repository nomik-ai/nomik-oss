#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — HubSpot OAuth smoke test.
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:hubspot
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'hubspot',
  displayName: 'HubSpot',
  authorizeUrlSubstring: 'app.hubspot.com',
  bannedMode: 'api_key',
  clientIdEnv: 'HUBSPOT_OAUTH_CLIENT_ID',
  clientSecretEnv: 'HUBSPOT_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
