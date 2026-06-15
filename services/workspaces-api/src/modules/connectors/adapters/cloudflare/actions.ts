// WS-CONNECTORS-SDK — Cloudflare connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Cloudflare API v4 endpoint
// (api.cloudflare.com/client/v4). The client owns bearer auth + the
// { success, errors, result } envelope handling.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction } from '../../restPassthrough';
import { getCloudflareContext } from './client';

export const cloudflareRequestAction = makeRestPassthroughAction({
  kind: 'cloudflare',
  description:
    'Call ANY Cloudflare API v4 endpoint (base https://api.cloudflare.com/client/v4). Provide `path`, optional ' +
    '`method` (default GET), `query`, and `body`. Account/zone ids go inline in the path. Examples — list zones: ' +
    '{path:"/zones"}; list DNS records: {path:"/zones/{zone_id}/dns_records"}; create DNS record: ' +
    '{path:"/zones/{zone_id}/dns_records", method:"POST", body:{type:"A", name:"a.example.com", content:"1.2.3.4"}}; ' +
    'list Workers: {path:"/accounts/{account_id}/workers/scripts"}. Reference: developers.cloudflare.com/api.',
  getClient: (ctx) => getCloudflareContext(ctx),
});

export const cloudflareActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  cloudflareRequestAction as ConnectorActionDefinition,
]);
