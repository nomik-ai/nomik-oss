// 🟣 PROVIDER-CLOUD — dual-layer wire interceptor harness.
//
// Connector adapters reach providers over TWO transports: global `fetch` (the 14
// raw-fetch adapters, modern SDKs) and the node `http`/`https` module (SDKs on
// their own agent / axios — stripe-default, slack, twilio, …). One mechanism can't
// catch both, so we install BOTH and register every provider origin on BOTH:
//   • undici `MockAgent` via setGlobalDispatcher  → catches global `fetch`
//   • `nock` (patches http/https)                 → catches node-http SDKs
// The SDK's actual transport decides which layer fires; both delegate to the SAME
// simulator, so a simulator author never thinks about transport. Both layers
// disableNetConnect ⇒ fail-closed (no real egress + self-verifying: a wrong-shaped
// reply makes the real SDK throw). Uninstalled ⇒ both transports untouched ⇒
// byte-identical production. See docs/specs/MOCK-PROVIDER-CLOUD.md.

import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, Agent, request as undiciRequest, type Dispatcher } from 'undici';
import nock from 'nock';
import { liveEnv } from '../../../infrastructure/config/environment';
import { realOriginHosts } from './realKinds';
import { currentWorkspaceIsReal } from './egressContext';
import { createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'workspaces-api-provider-cloud' });

export interface SimRequest {
  readonly method: string;
  /** pathname only (query stripped). */
  readonly path: string;
  readonly query: URLSearchParams;
  /** lower-cased header map. */
  readonly headers: Record<string, string>;
  /** raw request body string (undefined for bodyless requests). */
  readonly body?: string;
  readonly origin: string;
}

export interface SimResponse {
  readonly statusCode: number;
  /** Object → JSON-stringified; string → sent verbatim. */
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

export type Simulator = (req: SimRequest) => SimResponse;

const NOCK_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

let mockAgent: MockAgent | null = null;
let previous: Dispatcher | null = null;
// A REAL undici dispatcher (NOT the mock global, NOT nock-patched) used to proxy a
// real-workspace's node-http (nock-layer) egress straight to the provider. fetch/
// undici-layer egress falls through natively (the intercept matcher declines +
// enableNetConnect allows), so only the nock layer needs this explicit dispatcher.
let realDispatcher: Agent | null = null;
const registered = new Set<string>();

export function isInstalled(): boolean {
  return mockAgent !== null;
}

/** Origins currently holding a simulator intercept (test/diagnostic read). */
export function registeredOrigins(): ReadonlySet<string> {
  return registered;
}

export function installInterceptor(): MockAgent {
  if (mockAgent) return mockAgent;
  // undici (fetch)
  previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  mockAgent = agent;
  // Real dispatcher for the per-workspace nock-layer passthrough (see realPassthrough).
  realDispatcher = new Agent();
  // nock (node http/https)
  if (!nock.isActive()) nock.activate();
  nock.disableNetConnect();
  // Allowlist = always-open localhost + an env-gated external hole. Fail-closed is right for the
  // *simulated external connectors* (stripe.com, the QBO API, …) — the mock asserts their wire
  // SHAPES, so any unregistered EXTERNAL origin must fail-close. But two classes of egress are never
  // a simulated provider and fail-closing them has no isolation value, only breakage:
  //   1. localhost / 127.0.0.1 / ::1 — host INFRASTRUCTURE: the local Ollama embedder on :11434
  //      (embed-on-seed, knowledge search), inter-service calls, etc. No provider is localhost, so
  //      blocking it just silently nulls embeddings + breaks local infra. Allowed unconditionally.
  //   2. The agent's BYO-LLM provider (anthropic/openai kind) reaches its REAL endpoint for
  //      credential validation (validateLlmCredential's live test-call) in THIS process; without a
  //      hole the agent's brain can't validate and nothing boots. PROVIDER_CLOUD_PASSTHROUGH=h1,h2
  //      pokes a real-egress hole for those external hosts only (e.g. api.deepseek.com).
  //   3. PROVIDER_CLOUD_REAL_KINDS origins (realKinds.ts) — a connector carved out
  //      to hit the REAL provider under the mock cloud (e.g. a real Gmail connect).
  //      Its dedicated origins are also SKIPPED at registration (install.ts), so no
  //      interceptor shadows them; this hole lets the real SDK request egress.
  const passthrough = liveEnv.providerCloudPassthrough();
  const realHosts = [...realOriginHosts()];
  const isLocalInfra = (host: string) =>
    host.includes('localhost') || host.includes('127.0.0.1') || host.includes('::1');
  // Evaluated PER REQUEST (undici/nock call it on each connection attempt), so it can read the
  // ambient workspace from ALS. PROVIDER_CLOUD_REAL_WORKSPACES — a real-connector workspace reaches
  // ANY provider (its whole point); the undici layer falls through here, the nock layer proxies in
  // its reply callback. Non-real workspaces keep the fail-closed allowlist (localhost + passthrough
  // + per-kind realHosts) untouched.
  const allowed = (host: string) =>
    isLocalInfra(host) || currentWorkspaceIsReal() || passthrough.some((p) => host.includes(p)) || realHosts.some((h) => host.includes(h));
  agent.enableNetConnect(allowed);
  nock.enableNetConnect(allowed);
  return agent;
}

/** Proxy a real-workspace's node-http (nock-layer) request straight to the provider via a REAL
 *  undici dispatcher — bypasses BOTH nock (different transport) and the mock global dispatcher
 *  (explicit dispatcher). Returns nock's [statusCode, body, headers] tuple. */
async function realPassthrough(
  origin: string,
  method: string,
  pathWithQuery: string,
  reqHeaders: unknown,
  body?: string,
): Promise<[number, string, Record<string, string>]> {
  const url = origin.replace(/\/$/, '') + pathWithQuery;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(lower(reqHeaders))) {
    // Drop hop-by-hop / transport-managed headers — undici sets host/content-length itself.
    if (k === 'host' || k === 'content-length' || k === 'connection' || k === 'transfer-encoding') continue;
    headers[k] = v;
  }
  const sendBody = body != null && method !== 'GET' && method !== 'HEAD' ? body : undefined;
  const res = await undiciRequest(url, { method: method as Dispatcher.HttpMethod, headers, body: sendBody, dispatcher: realDispatcher ?? undefined });
  const text = await res.body.text();
  const ct = res.headers['content-type'];
  return [res.statusCode, text, { 'content-type': String(Array.isArray(ct) ? ct[0] : ct ?? 'application/json') }];
}

function lower(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (h && typeof h === 'object') {
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
      out[k.toLowerCase()] = Array.isArray(v) ? String(v[0]) : String(v);
    }
  }
  return out;
}

function bodyToString(b: unknown): string | undefined {
  if (b == null) return undefined;
  if (typeof b === 'string') return b;
  if (b instanceof Uint8Array || Buffer.isBuffer(b)) return Buffer.from(b as Uint8Array).toString('utf8');
  try {
    return JSON.stringify(b);
  } catch {
    return undefined;
  }
}

/** Run the simulator over a normalized request; return the wire reply parts. */
function runSim(origin: string, sim: Simulator, method: string, pathWithQuery: string, headers: unknown, body?: string) {
  const u = new URL(origin.replace(/\/$/, '') + pathWithQuery);
  let res: SimResponse;
  try {
    res = sim({
      method: String(method ?? 'GET').toUpperCase(),
      path: u.pathname,
      query: u.searchParams,
      headers: lower(headers),
      body,
      origin,
    });
  } catch (err) {
    // FAULT ISOLATION — a simulator bug must NEVER escape into the transport
    // callback. nock/undici invoke us inside an Immediate, so a throw here is an
    // UNCAUGHT exception that takes down the entire workspaces-api process (and,
    // because tsx --watch won't auto-restart on a crash, leaves the tenant control
    // plane dead until a file changes). Degrade to a mock 500 instead: the SDK/agent
    // sees an ordinary provider 500 (a handleable wire fault), the control plane
    // stays up, and the bug is logged loud for a real fix — never silently.
    const message = err instanceof Error ? err.message : String(err);
    // Logged loud (never silent) so a simulator bug surfaces for a real fix.
    logger.error('provider-cloud.simulator-threw', {
      method: String(method ?? 'GET').toUpperCase(),
      url: `${origin}${u.pathname}`,
      err: message,
      stack: err instanceof Error ? err.stack : undefined,
    });
    const data = JSON.stringify({ error: { code: 500, status: 'MOCK_SIMULATOR_ERROR', message } });
    return { statusCode: 500, data, headers: { 'content-type': 'application/json' } };
  }
  const data = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? null);
  return { statusCode: res.statusCode, data, headers: { 'content-type': 'application/json', ...(res.headers ?? {}) } };
}

/** Register a simulator for one origin on BOTH transports (idempotent per origin). */
export function registerSimulator(origin: string, sim: Simulator): void {
  const agent = installInterceptor();
  if (registered.has(origin)) return;
  registered.add(origin);

  // undici layer (global fetch). The path matcher DECLINES (returns false) when the ambient
  // workspace is real (PROVIDER_CLOUD_REAL_WORKSPACES) → no intercept matches → undici consults
  // enableNetConnect (which allows the host for a real workspace) → the MockAgent delegates to a
  // real connection. For every other request the matcher returns true → the simulator replies.
  agent
    .get(origin)
    .intercept({ path: () => !currentWorkspaceIsReal(), method: () => true })
    .reply((opts) => {
      const r = runSim(origin, sim, String(opts.method ?? 'GET'), String(opts.path), opts.headers, bodyToString(opts.body));
      return { statusCode: r.statusCode, data: r.data, responseOptions: { headers: r.headers } };
    })
    .persist();

  // nock layer (node http/https) — one persistent interceptor per method. A persistent nock
  // interceptor always matches, so we can't decline like undici; instead the reply proxies to the
  // REAL provider (realPassthrough) when the ambient workspace is real, else runs the simulator.
  const scope = nock(origin).persist();
  for (const method of NOCK_METHODS) {
    scope.intercept(/.*/, method).reply(async function (this: { req: { headers: unknown } }, uri: string, requestBody: unknown) {
      const body = typeof requestBody === 'string' ? requestBody : bodyToString(requestBody);
      if (currentWorkspaceIsReal()) return realPassthrough(origin, method, uri, this.req.headers, body);
      const r = runSim(origin, sim, method, uri, this.req.headers, body);
      return [r.statusCode, r.data, r.headers];
    });
  }
}

/** Restore both transports and forget all registered origins. */
export function uninstallInterceptor(): void {
  if (previous) setGlobalDispatcher(previous);
  if (realDispatcher) { void realDispatcher.close().catch(() => {}); realDispatcher = null; }
  mockAgent = null;
  previous = null;
  registered.clear();
  nock.cleanAll();
  nock.enableNetConnect();
}
