// WS-CONNECTORS-SDK — GoCardless connector action (full SDK passthrough).
//
// One passthrough tool dispatches any gocardless-nodejs service method, so the
// whole GoCardless API (developer.gocardless.com/api-reference) is reachable.

import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction } from '../../sdkPassthrough';
import { getGocardlessClient } from './client';

export const gocardlessApiAction = makeSdkPassthroughAction({
  name: 'api',
  kind: 'gocardless',
  description:
    'Call ANY GoCardless API method. `method` is the service path — e.g. "customers.create", "customers.list", ' +
    '"customers.find", "mandates.create", "mandates.list", "payments.create", "payments.list", "payments.cancel", ' +
    '"subscriptions.create", "payouts.list", "refunds.create". Create/list take a single object → use `params`. ' +
    'Methods that take an id first (find/cancel/update) → use positional `args`. Examples — create payment: ' +
    '{method:"payments.create", params:{amount:1000, currency:"GBP", links:{mandate:"MD123"}}}; ' +
    'find: {method:"customers.find", args:["CU123"]}. Reference: developer.gocardless.com/api-reference.',
  getClient: (ctx) => getGocardlessClient(ctx),
});

export const gocardlessActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  gocardlessApiAction as ConnectorActionDefinition,
]);
