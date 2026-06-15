// WS-CONNECTORS-SDK — Paddle connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Paddle Billing v2 endpoint, not a curated
// slice. The client owns api-key auth, the sandbox/production base, and error
// parsing.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction } from '../../restPassthrough';
import { getPaddleClient } from './client';

export const paddleRequestAction = makeRestPassthroughAction({
  kind: 'paddle',
  description:
    'Call ANY Paddle Billing v2 endpoint (base api.paddle.com / sandbox-api.paddle.com per the connection). ' +
    'Provide `path`, optional `method` (default GET), `query`, and `body`. Examples — list subscriptions: ' +
    '{path:"/subscriptions", query:{status:"active"}}; get transaction: {path:"/transactions/{id}"}; ' +
    'create product: {path:"/products", method:"POST", body:{name:"Pro", tax_category:"standard"}}. ' +
    'Reference: developer.paddle.com/api-reference.',
  getClient: (ctx) => getPaddleClient(ctx),
});

export const paddleActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  paddleRequestAction as ConnectorActionDefinition,
]);
