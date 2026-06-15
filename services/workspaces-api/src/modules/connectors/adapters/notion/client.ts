// WS-CONNECTORS-SDK — Notion Client helper.

import { Client } from '@notionhq/client';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential { access_token?: string }

export type NotionClientFactory = (token: string) => Client;
let factory: NotionClientFactory = (token) => new Client({ auth: token });

export function __setNotionClientFactory(f: NotionClientFactory | null): void {
  factory = f ?? ((token) => new Client({ auth: token }));
}

export function getNotionClient(ctx: ConnectorActionContext): Client {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) token = cred.access_token;
  else if (typeof cred === 'string' && cred) token = cred;
  else throw new Error('notion: missing access_token in binding credential');
  return factory(token);
}
