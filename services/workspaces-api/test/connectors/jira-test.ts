#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Jira (Atlassian 3LO) OAuth smoke test.
import { runOAuthSmoke } from './_harness-oauth';
runOAuthSmoke({
  kind: 'jira',
  displayName: 'Jira',
  authorizeUrlSubstring: 'auth.atlassian.com',
  bannedMode: 'api_key',
  clientIdEnv: 'JIRA_OAUTH_CLIENT_ID',
  clientSecretEnv: 'JIRA_OAUTH_CLIENT_SECRET',
}).then((failures) => process.exit(failures === 0 ? 0 : 1)).catch((e) => { console.error(e); process.exit(2); });
