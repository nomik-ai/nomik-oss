// WS-CONNECTORS-SDK — Twilio connector action (full SDK passthrough).
//
// One passthrough tool dispatches any twilio resource method, so the whole
// Twilio REST API (twilio.com/docs/usage/api) is reachable, not a curated slice.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getTwilioClient } from './client';

// Twilio resource instances back-reference the client (circular) but implement
// toJSON() returning the clean payload. Normalize instance + list-of-instances.
const plain = (x: unknown): unknown =>
  x && typeof (x as { toJSON?: () => unknown }).toJSON === 'function' ? (x as { toJSON: () => unknown }).toJSON() : x;
const unwrapTwilio = (raw: unknown): unknown => (Array.isArray(raw) ? raw.map(plain) : plain(raw));

export const twilioApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'twilio',
  description:
    'Call ANY Twilio API resource method. `method` is the resource path — e.g. "messages.create", ' +
    '"messages.list", "calls.create", "calls.list", "incomingPhoneNumbers.list", "verify.v2.services.create", ' +
    '"lookups.v2.phoneNumbers". `params` is the method\'s request object. Examples — send SMS: ' +
    '{method:"messages.create", params:{to:"+15551234567", from:"+15557654321", body:"Hello"}}; ' +
    'place call: {method:"calls.create", params:{to:"+1555…", from:"+1555…", url:"https://…/twiml"}}. ' +
    'Reference: twilio.com/docs/usage/api.',
  getClient: (ctx) => getTwilioClient(ctx).client,
  unwrap: unwrapTwilio,
});

export const twilioActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  twilioApiAction as ConnectorActionDefinition,
]);
