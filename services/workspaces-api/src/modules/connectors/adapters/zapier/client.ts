// WS-CONNECTORS-SDK Phase C — Zapier client helper. Zapier is the
// bidirectional automation hub (handoff §6B); the connector binding holds
// the operator-registered list of zapier-hook destinations + an optional
// HMAC signing secret used by inbound webhooks.

import type { ConnectorActionContext } from '../../types';

export interface ZapierDestination {
  /** Stable id (a slug-like string). */
  id: string;
  /** Operator-facing label. */
  label: string;
  /** Zapier-hosted hook URL (the URL is itself a secret — never logged). */
  url: string;
}

export interface ZapierCredential {
  destinations?: ZapierDestination[];
  /** HMAC-SHA256 secret for the inbound /v1/webhooks/zapier endpoint. */
  signing_secret?: string;
}

export interface ZapierContext {
  destinations: ZapierDestination[];
  signingSecret: string | undefined;
}

/** Test-seam hook for the outbound fetcher. Default = globalThis.fetch.
 *  Action tests inject a stub so no real Zapier hooks are pinged. */
export type ZapierFetcher = (url: string, init: RequestInit) => Promise<Response>;
let fetcher: ZapierFetcher = (url, init) => fetch(url, init);

export function __setZapierFetcher(f: ZapierFetcher | null): void {
  fetcher = f ?? ((url, init) => fetch(url, init));
}

export function getZapierFetcher(): ZapierFetcher {
  return fetcher;
}

export function getZapierContext(ctx: ConnectorActionContext): ZapierContext {
  const cred = ctx.credential as ZapierCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('zapier: missing credential');
  const destinations = Array.isArray(cred.destinations) ? cred.destinations : [];
  return {
    destinations,
    signingSecret: typeof cred.signing_secret === 'string' ? cred.signing_secret : undefined,
  };
}

export function findDestination(zctx: ZapierContext, idOrUrl: string): ZapierDestination | undefined {
  // Match by id first (preferred); fall back to direct URL match.
  return zctx.destinations.find((d) => d.id === idOrUrl)
      ?? zctx.destinations.find((d) => d.url === idOrUrl);
}
