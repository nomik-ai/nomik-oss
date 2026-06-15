// WS-CONNECTORS-SDK — Lemon Squeezy connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Lemon Squeezy API endpoint
// (api.lemonsqueezy.com/v1), not a curated slice. The client owns bearer auth.
// The API is JSON:API — bodies/results follow the { data: { type, attributes } } shape.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction } from '../../restPassthrough';
import { getLemonSqueezyClient } from './client';

export const lemonSqueezyRequestAction = makeRestPassthroughAction({
  kind: 'lemon_squeezy',
  description:
    'Call ANY Lemon Squeezy API endpoint (base https://api.lemonsqueezy.com/v1). JSON:API shape ' +
    '({data:{type, attributes}}). Provide `path`, optional `method` (default GET), `query`, and `body`. ' +
    'Examples — list orders: {path:"/orders", query:{"page[size]":50}}; get subscription: ' +
    '{path:"/subscriptions/{id}"}; list customers: {path:"/customers"}. Reference: docs.lemonsqueezy.com/api.',
  getClient: (ctx) => getLemonSqueezyClient(ctx),
});

export const lemonSqueezyActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  lemonSqueezyRequestAction as ConnectorActionDefinition,
]);
