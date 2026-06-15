// Brand metadata surfaced on the catalog endpoint — the data the Integrations
// Index needs to (a) GROUP every connector into the right section and (b) show
// the real official logo.
//
// • category   — the descriptor's free-text product category (marketplace kinds).
//                The FE maps these strings to a small set of display buckets.
// • brandDomain — the connector's registrable brand domain, derived from its API
//                baseURL. The FE renders the brand's favicon as the logo for the
//                long tail of connectors no curated icon set carries.
//
// Both are null for the handful of hand-built connectors whose category/logo the
// FE already covers with a curated map + brand glyph — except the monogram-only
// hand-built brands below, which get a curated domain so they show a real logo.

import { MARKETPLACE_CATEGORIES, MARKETPLACE_DOMAINS } from './marketplace/descriptors';
import { FAVICON_DENYLIST } from './faviconDenylist';

// Brand domains the favicon service has no icon for (probed — see
// scripts/probe-connector-favicons.ts). We omit brandDomain for these so the FE
// shows a monogram and never issues a request that 404s + logs to the console.
const NO_FAVICON = new Set<string>(FAVICON_DENYLIST);

// Hand-built connectors that render as initials monograms today (no simple-icons
// glyph, no inline brand path) but ARE recognisable brands — give them a brand
// domain so the favicon tier shows the real logo. Marketplace kinds derive their
// domain from the descriptor baseURL, so they're intentionally absent here.
const HANDBUILT_DOMAINS: Readonly<Record<string, string>> = Object.freeze({
  salesforce: 'salesforce.com',
  twilio: 'twilio.com',
  google_workspace: 'google.com',
  qonto: 'qonto.com',
  mercury: 'mercury.com',
  ramp: 'ramp.com',
  plaid: 'plaid.com',
  gocardless: 'gocardless.com',
  vapi: 'vapi.ai',
  cartesia: 'cartesia.ai',
});

/** The descriptor product category for a connector, or null when the FE's
 *  curated kind→bucket map already classifies it (hand-built kinds). */
export function categoryForKind(kind: string): string | null {
  return MARKETPLACE_CATEGORIES[kind] ?? null;
}

/** The brand domain whose favicon is the connector's logo, or null when no
 *  brand domain is knowable (per-tenant hosts), the FE has a curated glyph, or
 *  the favicon service has no icon for it (→ FE monogram, no 404). */
export function brandDomainForKind(kind: string): string | null {
  const domain = MARKETPLACE_DOMAINS[kind] ?? HANDBUILT_DOMAINS[kind] ?? null;
  return domain && !NO_FAVICON.has(domain) ? domain : null;
}
