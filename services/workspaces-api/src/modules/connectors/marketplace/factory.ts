// Descriptor-driven connector factory — MASS INTEGRATION (MISSING-CONNECTORS spec Part B).
//
// Generalizes the LLM `buildLlmConnector` pattern to EVERY connector: one
// descriptor row → a real, registered `Connector` whose single passthrough action
// calls the provider's OFFICIAL API (REST/GraphQL over `restPassthrough`, or an
// installed official SDK over `sdkPassthrough`). No per-connector files, no mocks.
//
// Why REST-passthrough is the default "official way": every official SDK is a thin
// wrapper over the provider's documented REST/GraphQL API; importing 100+ SDK
// packages into one service is untenable (install weight, native deps, drift).
// So a descriptor calls the SAME official endpoints the SDK would, via one shared
// HTTP engine — exactly how Zapier/Make/Pipedream scale to thousands. A descriptor
// MAY set `sdkPackage` to opt into SDK-passthrough for a package we already ship.
//
// The descriptor is the SINGLE SOURCE that feeds: the registry Connector, the
// passthrough action (+read-split risk), the scope policy, and the risk map.

import type { RiskCategory } from '@nomik/platform';
import type { AuthMethod, Connector, ConnectorActionContext, ConnectorActionDefinition, ConnectorKind } from '../types';
import { makeRestPassthroughAction, type RestClient, type RestPassthroughInput } from '../restPassthrough';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../sdkPassthrough';
import { SDK_CLIENTS } from './clients';
import type { ScopePolicy, TokenIdentity } from '../scopePolicy';

type EventClass = Connector['emits'][number];

/** How an api_key/basic credential is presented on the wire. */
export type AuthScheme = 'bearer' | 'token' | 'header' | 'basic' | 'query';

export interface ConnectorDescriptor {
  readonly kind: string;                 // CONNECTOR_KINDS slug
  readonly displayName: string;
  readonly category: string;             // UI grouping + docs
  /** Primary auth: api_key (paste a token), oauth (marketplace app), or basic. */
  readonly auth: 'api_key' | 'oauth' | 'basic';
  /** Official REST/GraphQL base, e.g. 'https://api.calendly.com'. */
  readonly baseURL: string;
  /** api_key/basic: how the key is sent (default 'bearer'). */
  readonly authScheme?: AuthScheme;
  /** For authScheme 'header'/'query': the header/param name (e.g. 'X-Api-Key'). */
  readonly authParam?: string;
  /** A literal prefix for 'header' schemes that need one (e.g. Klaviyo 'Klaviyo-API-Key '). */
  readonly authPrefix?: string;
  /** OAuth endpoints (REQUIRED when auth==='oauth'). Looked up from provider docs. */
  readonly oauth?: { authorizeUrl: string; tokenUrl: string; scopes: readonly string[]; offline?: boolean };
  /** Default risk category for WRITE calls (reads are free via the read-split). */
  readonly risk: RiskCategory;
  /** Binding scope: shared org account, or per-member identity (CPB `either`). */
  readonly scope: 'workspace_only' | 'either';
  readonly tokenIdentity?: TokenIdentity;  // default: 'user' for either, else 'account'
  readonly emits?: readonly EventClass[];
  /** Optional: use SDK-passthrough against an ALREADY-INSTALLED package instead of REST. */
  readonly sdkPackage?: string;
  /** GraphQL providers: the single POST endpoint path (default '' → baseURL is the endpoint). */
  readonly graphql?: boolean;
  /** Recipe demand count (provenance). */
  readonly demand?: number;
}

const HTTP_WRITE = /^(POST|PUT|PATCH|DELETE)$/i;

/** Extract the credential's secret material regardless of stored payload shape. */
function credString(cred: unknown, ...fields: string[]): string {
  if (typeof cred === 'string') return cred;
  if (cred && typeof cred === 'object') {
    const c = cred as Record<string, unknown>;
    for (const f of [...fields, 'apiKey', 'token', 'key', 'accessToken', 'access_token', 'secretKey', 'api_key']) {
      if (typeof c[f] === 'string' && c[f]) return c[f] as string;
    }
  }
  return '';
}

/** Build the auth headers for a request from the descriptor + decrypted credential. */
function authHeaders(d: ConnectorDescriptor, cred: unknown): Record<string, string> {
  if (d.auth === 'oauth') return { authorization: `Bearer ${credString(cred)}` };
  if (d.auth === 'basic') {
    const c = (cred && typeof cred === 'object' ? cred : {}) as Record<string, unknown>;
    const user = String(c.username ?? c.login ?? c.apiKey ?? credString(cred));
    const pass = String(c.password ?? c.secret ?? c.secretKey ?? '');
    return { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
  }
  // api_key
  const key = credString(cred);
  switch (d.authScheme ?? 'bearer') {
    case 'token': return { authorization: `Token ${key}` };
    case 'header': return { [d.authParam ?? 'X-API-Key']: `${d.authPrefix ?? ''}${key}` };
    case 'query': return {}; // injected into the URL in the client
    case 'bearer':
    default: return { authorization: `Bearer ${key}` };
  }
}

/** Resolve `{placeholder}` segments in a base URL from the binding credential
 *  (e.g. Shopify `{shop}`, BambooHR `{companyDomain}`, Freshdesk `{domain}`). The
 *  credential payload carries these per-binding (the user supplies their subdomain
 *  at connect time). An unresolved placeholder throws a clear, actionable error. */
function resolveBase(baseURL: string, cred: unknown): string {
  const c = (cred && typeof cred === 'object' ? cred : {}) as Record<string, unknown>;
  return baseURL.replace(/\{(\w+)\}/g, (_m, key: string) => {
    const v = c[key];
    if (typeof v !== 'string' || !v) throw new Error(`binding_config_missing: '${key}' is required in this connector's credential (host placeholder {${key}})`);
    return v;
  });
}

/** A generic official-REST client built from a descriptor (baseURL + auth). */
function descriptorRestClient(d: ConnectorDescriptor, ctx: ConnectorActionContext): RestClient {
  const cred = ctx.credential;
  const base = resolveBase(d.baseURL, cred).replace(/\/$/, '');
  return {
    async request<T = unknown>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T> {
      const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
      if (init?.query) for (const [k, v] of Object.entries(init.query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      if (d.auth === 'api_key' && (d.authScheme === 'query')) url.searchParams.set(d.authParam ?? 'api_key', credString(cred));
      const headers: Record<string, string> = { accept: 'application/json', ...authHeaders(d, cred) };
      if (init?.body !== undefined) headers['content-type'] = 'application/json';
      const r = await fetch(url.toString(), {
        method: init?.method ?? 'GET',
        signal: init?.signal ?? ctx.signal,
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      const text = await r.text();
      const json = text ? safeJson(text) : null;
      if (!r.ok) throw new Error(`http_${r.status}: ${typeof json === 'object' ? JSON.stringify(json) : text.slice(0, 300)}`);
      return json as T;
    },
  };
}
function safeJson(t: string): unknown { try { return JSON.parse(t); } catch { return t; } }

// SDK method-name read-split: list/get/retrieve/search/etc. are free reads.
const SDK_READ = /(^|\.)(list|get|retrieve|search|fetch|read|describe|count)/i;

/** Build the passthrough action for a descriptor. SDK passthrough (`<kind>_api`)
 *  when the descriptor opts into an installed official SDK (sdkPackage + a client
 *  constructor in SDK_CLIENTS); otherwise REST passthrough (`<kind>_request`) of
 *  the official API. Same rule the hand-written adapters follow. */
function descriptorAction(d: ConnectorDescriptor): ConnectorActionDefinition {
  const sdkFactory = d.sdkPackage ? SDK_CLIENTS[d.kind] : undefined;
  if (sdkFactory) {
    return makeSdkPassthroughAction({
      name: 'api',
      kind: d.kind,
      description:
        `Call ANY ${d.displayName} API method via its official SDK (${d.sdkPackage}). \`method\` is the ` +
        `dot-path on the client (e.g. "payments.list", "orders.create"); create/list/update take a single ` +
        `object → use \`params\`; id-first methods → use positional \`args\`. Reference: ${d.displayName} SDK docs.`,
      getClient: (ctx) => sdkFactory(ctx),
      classifyRisk: (input: SdkPassthroughInput) => (SDK_READ.test(input.method ?? '') ? null : d.risk),
      classifyVerb: (input: SdkPassthroughInput) => (SDK_READ.test(input.method ?? '') ? 'read' : 'write'),
    }) as ConnectorActionDefinition;
  }
  const base = makeRestPassthroughAction({
    kind: d.kind,
    description:
      `Call ANY ${d.displayName} API endpoint (base ${d.baseURL}). Provide \`path\`, optional \`method\` ` +
      `(default GET), \`query\`, and \`body\`. This is the official ${d.graphql ? 'GraphQL' : 'REST'} API — ` +
      `consult ${d.displayName}'s developer docs for paths.`,
    getClient: (ctx) => descriptorRestClient(d, ctx),
  });
  // Read-split: GET/HEAD are free (classifyRisk → null); writes carry the kind's risk.
  return {
    ...base,
    classifyRisk: (input) => (HTTP_WRITE.test((input as RestPassthroughInput).method ?? 'GET') ? d.risk : null),
    classifyVerb: (input) => (HTTP_WRITE.test((input as RestPassthroughInput).method ?? 'GET') ? 'write' : 'read'),
  } as ConnectorActionDefinition;
}

/** Descriptor → a real, registry-ready Connector. */
export function makeConnectorFromDescriptor(d: ConnectorDescriptor): Connector {
  const authModes: AuthMethod[] = d.auth === 'oauth' ? ['oauth'] : d.auth === 'basic' ? ['api_key'] : ['api_key'];
  return {
    kind: d.kind as ConnectorKind,
    displayName: d.displayName,
    authModes,
    ...(d.auth === 'oauth' && d.oauth
      ? { oauth: { authorizeUrl: d.oauth.authorizeUrl, tokenUrl: d.oauth.tokenUrl, scopes: d.oauth.scopes, clientIdEnv: `${d.kind.toUpperCase()}_OAUTH_CLIENT_ID`, clientSecretEnv: `${d.kind.toUpperCase()}_OAUTH_CLIENT_SECRET`, offline: d.oauth.offline ?? true } }
      : {}),
    emits: d.emits ?? [],
    actions: [descriptorAction(d)],
  };
}

/** Derive the scope policy for a descriptor (feeds the exhaustive SCOPE_POLICY). */
export function scopePolicyFromDescriptor(d: ConnectorDescriptor): ScopePolicy {
  if (d.scope === 'either') {
    return {
      default: 'either',
      defaultScopeWhenEither: { oauth: 'principal' },
      tokenIdentity: d.tokenIdentity ?? 'user',
      sensitivity: 'elevated',
      downscope: { supported: false, mode: 'none' },
    };
  }
  return { default: 'workspace_only', tokenIdentity: d.tokenIdentity ?? 'account', sensitivity: 'standard', downscope: { supported: false, mode: 'none' } };
}
