#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Notion OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'notion',
  displayName: 'Notion',
  authorizeUrlSubstring: 'api.notion.com',
  bannedMode: 'api_key',
  clientIdEnv: 'NOTION_OAUTH_CLIENT_ID',
  clientSecretEnv: 'NOTION_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
