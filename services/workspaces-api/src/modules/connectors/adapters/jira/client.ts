// WS-CONNECTORS-SDK — Jira client helper. jira.js wraps the Atlassian
// Cloud REST API around a single Version3Client (Issue + Comment + Search +
// Project surfaces). Auth = OAuth2 access token from the binding's vault
// payload + Jira `cloudid` (per WS-CONNECTORS-MARKETPLACE §5.1 OAuth hook).
//
// 🚨 The vault payload MUST include `cloudid` alongside `access_token`.
// Post-OAuth, the controller must call
// https://api.atlassian.com/oauth/token/accessible-resources to discover
// the user's tenant cloudid and store it. Every subsequent API call hits
// `https://api.atlassian.com/ex/jira/<cloudid>/rest/...`.

import { Version3Client } from 'jira.js';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
  cloudid?: string;
}

export type JiraClientFactory = (accessToken: string, cloudid: string) => Version3Client;
const defaultFactory: JiraClientFactory = (accessToken, cloudid) =>
  new Version3Client({
    host: `https://api.atlassian.com/ex/jira/${cloudid}`,
    authentication: { oauth2: { accessToken } },
  });

let factory: JiraClientFactory = defaultFactory;

export function __setJiraClientFactory(f: JiraClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getJiraClient(ctx: ConnectorActionContext): Version3Client {
  const cred = ctx.credential as OAuthCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('jira: missing credential');
  }
  if (typeof cred.access_token !== 'string' || !cred.access_token) {
    throw new Error('jira: missing access_token in binding credential');
  }
  if (typeof cred.cloudid !== 'string' || !cred.cloudid) {
    throw new Error('jira: missing cloudid in binding credential — call /oauth/token/accessible-resources at callback time');
  }
  return factory(cred.access_token, cred.cloudid);
}
