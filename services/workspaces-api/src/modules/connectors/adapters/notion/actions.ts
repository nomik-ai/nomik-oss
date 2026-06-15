// WS-CONNECTORS-SDK — Notion connector action (full SDK passthrough).
//
// One passthrough tool dispatches any @notionhq/client method, so the entire
// Notion API (developers.notion.com/reference) is reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../../sdkPassthrough';
import { getNotionClient } from './client';

// Notion methods needing a resource id (the Notion API returns a generic
// "body failed validation" on omission; the agent gets clearer context here).
function requireResourceIdForNotionMethods(input: SdkPassthroughInput): string | null {
  const m = input.method;
  let requiredKey: string | null = null;
  if (m === 'databases.query' || m === 'databases.retrieve' || m === 'databases.update') {
    requiredKey = 'database_id';
  } else if (m === 'pages.retrieve' || m === 'pages.update') {
    requiredKey = 'page_id';
  } else if (m === 'blocks.retrieve' || m === 'blocks.update' || m === 'blocks.delete' ||
             m === 'blocks.children.list' || m === 'blocks.children.append' ||
             m === 'comments.list') {
    requiredKey = 'block_id';
  } else if (m === 'users.retrieve') {
    requiredKey = 'user_id';
  }
  if (!requiredKey) return null;
  const params = input.params as Record<string, unknown> | undefined;
  const val = params?.[requiredKey];
  if (typeof val === 'string' && val.length > 0) return null;
  return `notion.api: method "${m}" requires params.${requiredKey} (Notion id, e.g. params: {${requiredKey}: "<id>", ...}).`;
}

export const notionApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'notion',
  description:
    'Call ANY Notion API method. `method` is the client path — e.g. "search", "pages.create", ' +
    '"pages.retrieve", "pages.update", "databases.query", "databases.create", "databases.retrieve", ' +
    '"blocks.children.list", "blocks.children.append", "blocks.update", "users.list", "comments.create". ' +
    '`params` is the method\'s request object. Examples — query db: ' +
    '{method:"databases.query", params:{database_id:"<id>", filter:{property:"Status", select:{equals:"Done"}}}}; ' +
    'create page: {method:"pages.create", params:{parent:{database_id:"<id>"}, properties:{Name:{title:[{text:{content:"Hi"}}]}}}}. ' +
    'Reference: developers.notion.com/reference.',
  getClient: (ctx) => getNotionClient(ctx),
  refineInput: requireResourceIdForNotionMethods,
});

export const notionActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  notionApiAction as ConnectorActionDefinition,
]);
