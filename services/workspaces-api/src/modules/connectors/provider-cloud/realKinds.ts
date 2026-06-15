// 🟣 PROVIDER-CLOUD — selectively REAL connectors under a mock cloud.
//
// MOCK_PROVIDER_CLOUD makes EVERY connector terminate in the simulator. A few
// kinds need to reach the REAL provider even so — e.g. connecting a real Gmail
// for QA while Stripe / QuickBooks / the marketplace all stay mocked.
// PROVIDER_CLOUD_REAL_KINDS=google_workspace carves those kinds out:
//   • their dedicated origins are NOT registered with the interceptor, so the
//     real SDK request falls through to the netConnect allowlist = real egress;
//   • the OAuth token endpoint is left un-stubbed → real token exchange + refresh;
//   • isMockConnectable()/isMockOAuthConnectable() return false → oauthStart
//     builds the REAL provider consent URL instead of /oauth/mock-authorize, and
//     the /mock/bind side-channel 404s for the kind.
// The real client_id/secret (connector.oauth.clientIdEnv/clientSecretEnv) must be
// set or oauthStart 503s "oauth-not-configured" — exactly the production contract.
//
// Origins are listed EXPLICITLY per kind, NOT derived from the simulator table,
// because some API origins are SHARED. google_workspace publishes on
// gmail.googleapis.com (Gmail-only) AND www.googleapis.com (Drive/Calendar — and
// the youtube / search-console marketplace family). We make ONLY
// gmail.googleapis.com + the token origin real, so Drive/Calendar and the Google
// marketplace mocks are untouched: "real Gmail, everything else mocked" holds
// literally. (Trade-off: a marketplace kind that OAuths via oauth2.googleapis.com
// can no longer mock-connect while google_workspace is carved out — the token
// origin is shared; no current scenario OAuth-connects one.)

import { liveEnv } from '../../../infrastructure/config/environment';
import type { ConnectorKind } from '../types';

interface RealOriginPlan {
  /** Full origins (scheme + host) to route to the REAL provider. Token origin first. */
  readonly origins: readonly string[];
}

// kind → the origins to make REAL when the kind is carved out. A kind in
// PROVIDER_CLOUD_REAL_KINDS with NO plan entry is ignored (stays mocked) so a
// typo/unsupported kind can never silently fail-close its real API calls.
const REAL_ORIGIN_PLAN: Partial<Record<ConnectorKind, RealOriginPlan>> = {
  google_workspace: {
    origins: [
      'https://oauth2.googleapis.com', // token exchange + refresh (oauthRefresh)
      'https://gmail.googleapis.com', // Gmail API (gmail_api: read / send / labels / threads)
      // NB: www.googleapis.com (Drive + Calendar + youtube/gsc marketplace) stays MOCKED.
    ],
  },
};

/** The kinds the operator asked to run REAL, intersected with what we can fulfil. */
export function realKinds(): Set<ConnectorKind> {
  const out = new Set<ConnectorKind>();
  for (const k of liveEnv.providerCloudRealKinds()) {
    if (REAL_ORIGIN_PLAN[k as ConnectorKind]) out.add(k as ConnectorKind);
  }
  return out;
}

/** Is this kind carved out to reach the real provider (and thus NOT mock-connectable)? */
export function isRealKind(kind: ConnectorKind): boolean {
  return realKinds().has(kind);
}

/** Full origins (https://host) the active real-kinds reach the REAL provider on. */
export function realOrigins(): Set<string> {
  const out = new Set<string>();
  for (const kind of realKinds()) {
    for (const o of REAL_ORIGIN_PLAN[kind]?.origins ?? []) out.add(o);
  }
  return out;
}

/** Bare hosts (no scheme) — for the interceptor's enableNetConnect allowlist. */
export function realOriginHosts(): Set<string> {
  const out = new Set<string>();
  for (const o of realOrigins()) {
    try {
      out.add(new URL(o).host);
    } catch {
      /* malformed plan entry — skip */
    }
  }
  return out;
}
