// Per-kind OFFICIAL-SDK client constructors for descriptor connectors that opt
// into SDK passthrough (descriptor.sdkPackage set). Mirrors the hand-written
// adapters/<kind>/client.ts pattern: each SDK constructs differently, so the glue
// can't be fully generic — but it's one small constructor per connector, and the
// factory falls back to REST passthrough (the same official API) for any kind
// without an entry here. Add a connector to SDK mode = install its package +
// add one line here + set `sdkPackage` on its descriptor.

import { SquareClient, SquareEnvironment } from 'square';
import type { ConnectorActionContext } from '../types';

/** Pull the secret from a credential payload regardless of stored shape. */
function tokenOf(cred: unknown): string {
  if (typeof cred === 'string') return cred;
  if (cred && typeof cred === 'object') {
    const c = cred as Record<string, unknown>;
    for (const f of ['accessToken', 'access_token', 'token', 'apiKey', 'api_key']) {
      if (typeof c[f] === 'string' && c[f]) return c[f] as string;
    }
  }
  return '';
}

export type SdkClientFactory = (ctx: ConnectorActionContext) => unknown;

/** kind → official-SDK root the SDK-passthrough dispatcher walks (`<kind>_api`). */
export const SDK_CLIENTS: Record<string, SdkClientFactory> = {
  // Square (v44: SquareClient/SquareEnvironment; resource-tree, e.g. method "payments.list").
  square: (ctx) => new SquareClient({ token: tokenOf(ctx.credential), environment: SquareEnvironment.Production }),
};
