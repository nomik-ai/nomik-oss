// WS-CONNECTORS-SDK — Vapi connector action (full SDK passthrough).
//
// One passthrough tool dispatches any @vapi-ai/server-sdk method, so the whole
// Vapi API (docs.vapi.ai/api-reference) is reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getVapiClient } from './client';

export const vapiApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'vapi',
  description:
    'Call ANY Vapi API method. `method` is the client path — e.g. "calls.create", "calls.get", "calls.list", ' +
    '"assistants.create", "assistants.list", "assistants.update", "phoneNumbers.list", "tools.create". ' +
    '`params` is the method\'s request object. Examples — outbound call: ' +
    '{method:"calls.create", params:{assistantId:"<id>", customer:{number:"+15551234567"}, phoneNumberId:"<id>"}}; ' +
    'list assistants: {method:"assistants.list"}. Methods that take an id first (get/update) → positional `args`. ' +
    'Reference: docs.vapi.ai/api-reference.',
  getClient: (ctx) => getVapiClient(ctx),
});

export const vapiActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  vapiApiAction as ConnectorActionDefinition,
]);
