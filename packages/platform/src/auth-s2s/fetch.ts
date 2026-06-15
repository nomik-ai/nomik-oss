// P1.6 — s2sFetch: opt-in fetch wrapper that auto-mints a service token and
// forwards the inbound `request_id` as `X-Request-Id`. The "outbound trace
// stitching" half of D-BO-22 + the `platform.request_log` foundation in
// spec §5.9.7.
//
// Today every outbound s2s caller hand-rolls the same three lines:
//   const token = mintServiceToken('agents-api');
//   const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
// — and NO ONE forwards the inbound `X-Request-Id`. So a trace stops at the
// receiver's edge: workspaces-api logs requestId=abc on the inbound, calls
// runtime-api, runtime-api logs requestId=xyz (freshly minted in
// `requestLogContext`), and operator forensics has to reconstruct the cross-
// service hop by timestamp + ip. `s2sFetch` closes that gap.
//
// Migration target (intentionally NOT done in this commit per the dispatch's
// "keep blast radius small"):
//   - services/agents-api/src/infrastructure/http/RuntimeApiClient.ts
//   - services/agents-api/src/infrastructure/http/TemplatesApiClient.ts
//   - services/runtime-api/src/infrastructure/http/AgentsApiHireHttpClient.ts
//   - services/workspaces-api/src/application/services/StuckAgentReconciler.ts
//   - services/workspaces-api/src/infrastructure/billing/Ws3CapClient.ts
//
// Spec: docs/specs/BACKOFFICE.md §5.9.7 (request-trace v1), D-BO-22 (X-Request-Id
// forwarding), D-BO-28 (platform.request_log per-service).

import { getCurrentLogContext } from '../observability/logger';
import { mintServiceToken } from './index';

export interface S2sFetchFactoryOptions {
  /** This service's name — becomes the `sub` claim on every minted token.
   *  Receivers pin this via `requireServiceAuth(expectedCaller)`. */
  callerService: string;
  /** Override the audience on every mint. Defaults to `agentworkspace-services`. */
  audience?: string;
  /** Override the token TTL on every mint. Defaults to '5m'. */
  ttl?: string;
  /** Override the underlying fetch impl. Defaults to `globalThis.fetch`.
   *  Tests inject a stub; production never sets it. */
  fetchImpl?: typeof globalThis.fetch;
}

/** Per-call s2s options — orthogonal to `RequestInit`, so the wrapper stays a
 *  drop-in over `fetch` for callers that need none of this. */
export interface S2sCallOptions {
  /** Extra non-standard claims to BIND into the minted token for THIS call.
   *  Threaded straight into `MintServiceTokenOptions.claims`, so the receiver
   *  reads them from `req.servicePrincipal.claims` and authorizes off them
   *  instead of trusting the request body. The canonical use is a per-workspace
   *  scope: `{ workspaceId }` — an internal route can then 403 a token whose
   *  claimed workspace doesn't match the requested one. Keys colliding with
   *  reserved JWT claims (sub/aud/iss/iat/exp/nbf/jti) are ignored on verify. */
  claims?: Record<string, string | number | boolean>;
}

export type S2sFetch = (
  url: string | URL | Request,
  init?: RequestInit,
  s2sOpts?: S2sCallOptions,
) => Promise<Response>;

/** Construct a service-bound fetch wrapper. Call once at boot, then reuse the
 *  returned function for every outbound s2s call:
 *
 *    // at boot
 *    const s2s = createS2sFetch({ callerService: 'agents-api' });
 *
 *    // at a call site (inside an inbound request handler — requestLogContext
 *    // is on the middleware chain, so the AsyncLocalStorage carries the inbound
 *    // request_id)
 *    const res = await s2s('http://runtime-api:3104/api/sandbox/_s2s/sessions', {
 *      method: 'POST',
 *      body: JSON.stringify({ workspaceId, agentId }),
 *    });
 *
 *  Per-call header behaviour:
 *   - `Authorization` is set to `Bearer <token>` UNLESS the caller already set
 *     one (the caller's explicit choice wins).
 *   - `X-Request-Id` is set to the inbound `requestId` from
 *     `getCurrentLogContext()` UNLESS the caller already set one. If the
 *     ALS is unbound (boot-time call, cron, retry on a worker thread without
 *     a request context), `X-Request-Id` is OMITTED — never falsified with
 *     a fresh UUID. The receiver will then assign its own per
 *     `requestLogContext`.
 *   - `Content-Type` is left to the caller — `s2sFetch` doesn't assume JSON.
 *
 *  Per-call scoping (third arg, `S2sCallOptions`):
 *   - `claims` binds extra claims into THIS call's token (e.g. `{ workspaceId }`
 *     for a per-workspace-scoped internal call). The receiver authorizes off
 *     `req.servicePrincipal.claims` rather than the request body, so a leaked
 *     fleet key can't read/write another workspace's data on a claim-validating
 *     route:
 *
 *       await s2s(url, { signal }, { claims: { workspaceId } });
 */
export function createS2sFetch(opts: S2sFetchFactoryOptions): S2sFetch {
  if (!opts.callerService || typeof opts.callerService !== 'string') {
    throw new Error('createS2sFetch requires a non-empty callerService');
  }
  const audience = opts.audience;
  const ttl = opts.ttl;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('createS2sFetch: globalThis.fetch unavailable — Node 18+ required');
  }

  return async function s2sFetch(url, init, s2sOpts) {
    const token = mintServiceToken(opts.callerService, audience, {
      ...(ttl ? { ttl } : {}),
      ...(s2sOpts?.claims ? { claims: s2sOpts.claims } : {}),
    });
    const headers = new Headers(init?.headers);

    if (!headers.has('authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (!headers.has('x-request-id')) {
      const requestId = getCurrentLogContext().requestId;
      if (requestId) headers.set('X-Request-Id', requestId);
    }

    return fetchImpl(url, { ...init, headers });
  };
}
