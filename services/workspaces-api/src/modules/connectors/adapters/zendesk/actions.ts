// WS-CONNECTORS-SDK — Zendesk connector action (full SDK passthrough via node-zendesk).
//
// One passthrough tool dispatches any node-zendesk sub-client method, so the
// whole Zendesk Core API is reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getZendeskClient } from './client';

export const zendeskApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'zendesk',
  description:
    'Call ANY Zendesk Core API method via node-zendesk. `method` is the sub-client path — e.g. ' +
    '"tickets.create", "tickets.show", "tickets.update", "tickets.list", "tickets.delete", ' +
    '"users.create", "users.show", "users.search", "organizations.list", "search.query", "macros.list". ' +
    'Create/update with a single body object → use `params` (node-zendesk wraps it; e.g. {ticket:{…}}). ' +
    'Methods that take an id first (show/update/delete) → use positional `args`. ' +
    'To READ/SEARCH (the most common first call): list with {method:"tickets.list"}; search across the ' +
    'account with {method:"search.query", params:{query:"type:ticket status<solved"}} — NOT a bare ' +
    '"search". Examples — create: ' +
    '{method:"tickets.create", params:{ticket:{subject:"Help", comment:{body:"…"}}}}; ' +
    'show: {method:"tickets.show", args:[12345]}. Reference: developer.zendesk.com/api-reference.',
  getClient: (ctx) => getZendeskClient(ctx),
});

export const zendeskActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  zendeskApiAction as ConnectorActionDefinition,
]);
