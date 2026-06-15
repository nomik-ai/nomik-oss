// OAuth public-client registry for the Nomik Bridge extension (BROWSER-EXTENSION-RELAY §5, D-BXR-3).
//
// `browser_extension` is a PUBLIC client (no secret — a browser extension can't keep one), so PKCE is
// mandatory and the redirect_uri is allow-listed by pattern. Kept as a small self-contained module
// (NOT the zod config schema) because services/accounts-api/src/config/environment.ts is concurrently
// locked; extra dev redirect URIs can be added via EXTENSION_EXTRA_REDIRECT_URIS (comma-separated).

export interface OAuthClient {
  clientId: string;
  /** Public client: no secret, PKCE required. */
  isPublic: true;
  redirectUriPatterns: RegExp[];
  scopes: string[];
}

// Canonical client id for the first-party web/BFF cookie flow (login, register,
// SSO, change-password). Every session minted by that flow STAMPS this id on
// auth.sessions.client_id; the OAuth public-client flow stamps its own registered
// id ('browser_extension'). Refresh rotation enforces that the refreshing client
// matches the session's stamp — a web-cookie refresh cannot rotate an
// extension-bound session and vice-versa (BROWSER-EXTENSION-RELAY §5, RFC 9700
// client-binding). NOT an OAuth registry client: it issues no authorization codes
// and has no redirect allow-list — it's purely the provenance marker for the
// first-party cookie session.
export const WEB_BFF_CLIENT_ID = 'web_bff';

// Registered id for the OAuth public client (the Nomik Bridge extension). Stamped on
// auth.sessions.client_id for every session the extension flows mint — both the
// authorization_code exchange and the first-party extension-session auto-sign-in — so refresh
// rotation stays client-bound (RFC 9700). Mirrors '@nomik/browser-relay-protocol's
// EXTENSION_OAUTH_CLIENT_ID; kept local because accounts-api does not depend on that package.
export const EXTENSION_OAUTH_CLIENT_ID = 'browser_extension';

// launchWebAuthFlow redirects to https://<EXTENSION_ID>.chromiumapp.org/ (Chromium) — the extension id
// is 32 chars from a–p. Firefox uses moz-extension://<uuid>/. A packaged chrome-extension://<id>/ page
// is also permitted for the device-authorization fallback.
const EXTENSION_CLIENT: OAuthClient = {
  clientId: EXTENSION_OAUTH_CLIENT_ID,
  isPublic: true,
  redirectUriPatterns: [
    /^https:\/\/[a-p]{32}\.chromiumapp\.org\/.*$/,
    /^chrome-extension:\/\/[a-p]{32}\/.*$/,
    /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/.*$/,
    ...extraRedirectPatterns(),
  ],
  scopes: ['workspace.browse', 'offline_access'],
};

function extraRedirectPatterns(): RegExp[] {
  const raw = process.env.EXTENSION_EXTRA_REDIRECT_URIS;
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    // Exact-match each configured dev URI (escape regex metachars).
    .map((uri) => new RegExp(`^${uri.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
}

export function getOAuthClient(clientId: string): OAuthClient | null {
  return clientId === EXTENSION_CLIENT.clientId ? EXTENSION_CLIENT : null;
}

export function isAllowedRedirect(client: OAuthClient, redirectUri: string): boolean {
  return typeof redirectUri === 'string' && client.redirectUriPatterns.some((re) => re.test(redirectUri));
}

export function scopesAllowed(client: OAuthClient, requested: string[]): boolean {
  return requested.every((s) => client.scopes.includes(s));
}
