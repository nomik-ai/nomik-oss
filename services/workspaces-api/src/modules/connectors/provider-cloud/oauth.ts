// 🟣 PROVIDER-CLOUD — OAuth token-endpoint simulation (MOCK-CONNECT-PARITY P3).
//
// Simulates the SERVER leg of every OAuth connector's grant flow so the REAL
// product rails (oauthStart → mock-authorize → oauthCallback.exchangeCode, and
// later oauthRefresh.refreshOAuthToken) terminate in the mock instead of a real
// provider. Endpoints are DERIVED from the registry (every `connector.oauth.
// tokenUrl`), not hand-listed — a new OAuth kind is simulated the moment its
// registry entry lands.
//
// Two grants:
//   authorization_code — the code was minted by /oauth/mock-authorize as
//     `mock~ws~<workspaceId>~<kind>`; the response is the kind's REAL-shaped,
//     ws-marked credential (mockCredentialFor — the same single source mockBind
//     vaults) dressed in standard OAuth token fields. The callback vaults
//     `{...tokenJson}`, so the blob is a superset of what the adapter needs.
//   refresh_token — rotation MUST keep the `~ws~` tenancy marker (the pre-parity
//     stub returned a bare 'mock_rotated_access_token', silently dropping the
//     workspace scope → every later simulator call fell to the shared
//     `__default__` world; MOCK-CONNECT-PARITY.md §1.5).
//
// Composition, not registration: 9 of the 16 token origins are ALSO an API
// simulator's origin (slack.com, api.hubapi.com, api.notion.com, …) and
// registerSimulator is first-wins per origin — so token handling is a
// FIRST-CHANCE wrapper (`withOAuthTokenEndpoints`) applied to every simulator
// at install time, plus standalone stubs for the orphan token-only origins
// (oauth2.googleapis.com, connect.stripe.com, oauth.platform.intuit.com, …).
//
// WhatsApp is excluded: Meta's Embedded Signup is not a plain code grant (the
// callback augments via /me/businesses graph reads the simulator doesn't model,
// and its credential field is `accessToken`, not `access_token`). Its api_key
// paste path is still mock-covered (P4).

import { registerSimulator, type SimRequest, type SimResponse, type Simulator } from './interceptor';
import { mockToken, workspaceFromAuth } from './state';
import { mockCredentialFor } from './mockCredentials';
import { realOrigins } from './realKinds';
import { listConnectors } from '../registry';
import type { ConnectorKind } from '../types';

interface TokenEndpoint {
  /** kind → its declared scopes. A token endpoint is NOT 1:1 with kinds — the
   *  whole Google marketplace family shares oauth2.googleapis.com/token, the
   *  Atlassian family auth.atlassian.com, … The grant handler disambiguates
   *  from the carrier itself: every mock code / refresh_token embeds the kind
   *  (`…~ws~<id>~<kind>`). */
  readonly kinds: Map<ConnectorKind, readonly string[]>;
}

const OAUTH_MOCK_UNSUPPORTED: ReadonlySet<string> = new Set(['whatsapp']);

// `origin path` → endpoint. Built lazily (first use) so module-init order never
// races the registry. listConnectors() includes the marketplace descriptors —
// their fixed-URL OAuth kinds are simulated too; per-tenant-host templates
// ({pbx_fqdn}, {accountId}, {baseUrl}, …) are SKIPPED: a customer-owned host
// can't be simulated without an instance convention, so those kinds simply
// stay non-mock-connectable (isMockOAuthKind false ⇒ catalog `configured`
// stays honest). The lone resolvable template is {subdomain} → the fixed
// "northwind" instance the zendesk-family simulator registered (install.ts).
let ENDPOINTS: Map<string, TokenEndpoint> | null = null;
let OAUTH_KINDS: Set<ConnectorKind> | null = null;
function endpoints(): Map<string, TokenEndpoint> {
  if (ENDPOINTS) return ENDPOINTS;
  ENDPOINTS = new Map();
  OAUTH_KINDS = new Set();
  for (const c of listConnectors()) {
    if (!c.oauth || OAUTH_MOCK_UNSUPPORTED.has(c.kind)) continue;
    const tokenUrl = c.oauth.tokenUrl.replace('{subdomain}', 'northwind');
    if (tokenUrl.includes('{')) continue; // unresolved per-tenant host template
    let u: URL;
    try { u = new URL(tokenUrl); } catch { continue; }
    const k = `${u.origin} ${u.pathname}`;
    let ep = ENDPOINTS.get(k);
    if (!ep) { ep = { kinds: new Map() }; ENDPOINTS.set(k, ep); }
    ep.kinds.set(c.kind, c.oauth.scopes);
    OAUTH_KINDS.add(c.kind);
  }
  return ENDPOINTS;
}

/** Does this kind have a simulated token endpoint? (P2's oauthStart branch +
 *  the catalog `configured` decoration ask this via isMockOAuthConnectable.) */
export function isMockOAuthKind(kind: ConnectorKind): boolean {
  endpoints();
  return OAUTH_KINDS!.has(kind);
}

/** The kind a mock carrier names: `…~ws~<id>~<kind>` (mockToken grammar). */
function kindFromCarrier(carrier: string): string | null {
  const m = /~ws~[^~\s]+~([^~\s]+)$/.exec(carrier);
  return m ? m[1] : null;
}

/** Unsigned mock OIDC id_token (`alg:none`) for the google_workspace grant —
 *  describeGoogleAccount reads the `hd` claim → tier_detected
 *  'Workspace: northwind.com', and extractProviderAccount captures the account,
 *  so D5/D6 consent-receipt fidelity holds in mock too. */
function mockGoogleIdToken(): string {
  const b64u = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({
    hd: 'northwind.com',
    email: 'ops@northwind.com',
    sub: 'northwind-mock-account',
  })}.mock`;
}

/** First-chance token-endpoint handler. Returns null when the request is not a
 *  token exchange (caller falls through to the API simulator). */
export function oauthTokenResponse(req: SimRequest): SimResponse | null {
  if (req.method !== 'POST') return null;
  const ep = endpoints().get(`${req.origin} ${req.path}`);
  if (!ep) return null;

  const form = new URLSearchParams(req.body ?? '');
  const grant = form.get('grant_type');
  const carrier =
    grant === 'authorization_code' ? form.get('code')
    : grant === 'refresh_token' ? form.get('refresh_token')
    : null;
  if (carrier === null) {
    return {
      statusCode: 400,
      body: { error: 'unsupported_grant_type', error_description: 'mock token endpoint: grant_type must be authorization_code or refresh_token' },
    };
  }
  if (!carrier.includes('~ws~')) {
    // A tenancy-less code/refresh_token would scope every later simulator call
    // to the shared __default__ world (the §1.5 bug class) — fail VISIBLY.
    return {
      statusCode: 400,
      body: { error: 'invalid_grant', error_description: 'mock token endpoint requires a ~ws~-marked code / refresh_token (start at /oauth/mock-authorize)' },
    };
  }
  // Disambiguate the kind on a SHARED endpoint (google family, atlassian, …)
  // from the carrier's own kind suffix; a single-kind endpoint forgives a
  // carrier that doesn't name it.
  const named = kindFromCarrier(carrier) as ConnectorKind | null;
  const kind = named && ep.kinds.has(named)
    ? named
    : ep.kinds.size === 1 ? [...ep.kinds.keys()][0] : null;
  if (!kind) {
    return { statusCode: 400, body: { error: 'invalid_grant', error_description: `carrier kind ${named ?? '?'} does not belong to this token endpoint` } };
  }
  const ws = workspaceFromAuth(carrier);
  const cred = mockCredentialFor(kind, ws);
  if (!cred) {
    // Unreachable while every OAuth head kind has a credential factory entry —
    // kept as a typed failure so a future registry/factory drift is loud.
    return { statusCode: 400, body: { error: 'invalid_client', error_description: `no mock credential factory for ${kind}` } };
  }
  return {
    statusCode: 200,
    body: {
      // Fallback FIRST so a factory access_token (every head kind) overrides it
      // via the spread; marketplace factories keyed on another field (apiKey …)
      // still satisfy the callback's access_token requirement, ws-marked.
      access_token: mockToken('oauth_at', ws, kind),
      ...cred, // access_token (+ realm_id / instance_url / cloudid / subdomain …) — ws-marked
      token_type: 'bearer',
      expires_in: 3600, // forces the REAL refresh path to exercise ~1h in
      refresh_token: mockToken('refresh', ws, kind), // ws-marked ⇒ rotation keeps tenancy
      scope: (ep.kinds.get(kind) ?? []).join(' '),
      ...(kind === 'google_workspace' ? { id_token: mockGoogleIdToken() } : {}),
    },
  };
}

/** Wrap a simulator so token exchanges are answered first-chance on origins the
 *  API simulator also owns. Exact (origin, POST, path) match — zero shadowing. */
export function withOAuthTokenEndpoints(sim: Simulator): Simulator {
  return (req) => oauthTokenResponse(req) ?? sim(req);
}

const tokenOnly: Simulator = (req) =>
  oauthTokenResponse(req) ?? {
    statusCode: 404,
    body: { error: 'invalid_request', error_description: `${req.method} ${req.path}` },
  };

/** Register standalone stubs for token origins no API simulator claims.
 *  registerSimulator is first-wins, so calling it for EVERY token origin is the
 *  cheap correct move: collision origins keep their (wrapped) API simulator;
 *  orphan origins get the token-only stub. MUST run after the simulators. */
export function registerOAuthStubs(): void {
  const real = realOrigins();
  for (const key of endpoints().keys()) {
    const origin = key.slice(0, key.indexOf(' '));
    // A carved-out real-kind (PROVIDER_CLOUD_REAL_KINDS) does its token exchange +
    // refresh against the REAL provider — leave its token origin un-stubbed.
    if (real.has(origin)) continue;
    registerSimulator(origin, tokenOnly);
  }
}

/** Count of simulated token endpoints (boot log). */
export function oauthTokenEndpointCount(): number {
  return endpoints().size;
}
