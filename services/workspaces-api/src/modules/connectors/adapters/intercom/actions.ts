// WS-CONNECTORS-SDK — Intercom connector action (full SDK passthrough).
//
// One passthrough tool dispatches any intercom-client method, so the entire
// Intercom API (developers.intercom.com/docs/references) is reachable.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getIntercomClient } from './client';

export const intercomApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'intercom',
  description:
    'Call ANY Intercom API method. `method` is the client path — e.g. "contacts.create", "contacts.find", ' +
    '"contacts.search", "conversations.create", "conversations.find", "conversations.reply", ' +
    '"conversations.search", "tickets.create", "articles.create", "companies.createOrUpdate", "tags.create". ' +
    '`params` is the method\'s request object. Examples — create contact: ' +
    '{method:"contacts.create", params:{role:"user", email:"a@b.com"}}; reply: ' +
    '{method:"conversations.reply", params:{conversation_id:"123", body:"…", message_type:"comment", type:"admin", admin_id:"456"}}. ' +
    'Reference: developers.intercom.com/docs/references.',
  getClient: (ctx) => getIntercomClient(ctx),
});

export const intercomActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  intercomApiAction as ConnectorActionDefinition,
]);
