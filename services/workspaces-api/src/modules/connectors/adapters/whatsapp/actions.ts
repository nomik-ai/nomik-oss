// WS-CONNECTORS-SDK — WhatsApp connector action (full Graph API passthrough).
//
// The Meta WhatsApp Cloud API is the Graph API (graph.facebook.com/v18.0). One
// HTTP passthrough reaches all of it. The client substitutes the literal
// `{phone_number_id}` token with the vault-held sender id, so the agent sends
// messages without ever handling that value.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction } from '../../restPassthrough';
import { getWhatsappClient } from './client';

export const whatsappRequestAction = makeRestPassthroughAction({
  kind: 'whatsapp',
  description:
    'Call ANY Meta WhatsApp Cloud API (Graph v18.0) endpoint. Use the literal token "{phone_number_id}" in the ' +
    'path for the sender — it is filled from the connection. Provide `path`, optional `method` (default GET), ' +
    '`query`, `body`. Examples — send text: {path:"{phone_number_id}/messages", method:"POST", ' +
    'body:{messaging_product:"whatsapp", to:"15551234567", type:"text", text:{body:"Hello"}}}; send template: ' +
    '{path:"{phone_number_id}/messages", method:"POST", body:{messaging_product:"whatsapp", to:"…", type:"template", template:{name:"hello_world", language:{code:"en_US"}}}}; ' +
    'get message status: {path:"/{message_id}", query:{fields:"status"}}. Reference: developers.facebook.com/docs/whatsapp/cloud-api.',
  getClient: (ctx) => getWhatsappClient(ctx),
});

export const whatsappActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  whatsappRequestAction as ConnectorActionDefinition,
]);
