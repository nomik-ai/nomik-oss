// Connector action HTTP client for the chat-inline `card.connect` flow.
//
// The widget producer (Oracle's oracle.suggest_connector, runtime-api's
// HireBlockedHandler) declares the action target path in
// doc.actions[actionId]; this client honors THAT path verbatim — we never
// reconstruct it client-side. That preserves the @nomik/widgets contract:
// producer owns the route, host owns the UX shell.
//
// Uses the global authed-fetch shim (installAuthedFetch at app boot) so
// silent 401-refresh works automatically — same pattern as workflowsApi and
// widgetActionRouter. Adding a parallel axios client here would bypass the
// shim and break the refresh story.
//
// Two flows, two functions:
//   - createConnection(path, body)  → POST { authMode: 'api_key', payload }
//   - startOauth(path)              → POST {} (or { subdomain }) → { redirectUrl }

import { withAuth } from '@/shared/api/auth-headers'
import { ApiHttpError } from '@/shared/api/extractError'

export interface CreateConnectionBody {
  authMode: 'api_key'
  payload: Record<string, string>
}

export interface OauthStartResult {
  bindingId: string
  /** Provider authorize URL — the chat host opens this in a popup, listens
   *  for the callback page's postMessage, then closes. */
  redirectUrl: string
}

/** Parse a connectors-api response and throw a typed error on !ok so the
 *  modal's `extractApiProblem` can route on `type` (invalid_credential,
 *  malformed_payload, rate_limited, provider_unreachable) and `status`. */
async function callJson<T>(path: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = withAuth() as Record<string, string>
  headers['Content-Type'] = 'application/json'
  headers['Accept'] = 'application/json'
  const res = await fetch(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: 'include',
  })
  let parsed: unknown = null
  try { parsed = await res.json() } catch { /* tolerate empty / non-JSON */ }
  if (!res.ok) {
    const problem = parsed as { type?: string; detail?: string; code?: string; error?: { message?: string } } | null
    throw new ApiHttpError(
      res.status,
      problem?.type ?? 'unknown',
      problem?.detail ?? problem?.error?.message ?? `HTTP ${res.status}`,
      problem?.code,
      parsed,
    )
  }
  const envelope = parsed as { data?: T } | null
  return (envelope?.data ?? parsed) as T
}

/** POST to the producer-declared `connections` path. Wire body matches
 *  console-web's IntegrationsIndex — the backend doesn't differentiate
 *  surfaces. Returns the new binding row in the `data` envelope. */
export function createConnection(path: string, body: CreateConnectionBody): Promise<unknown> {
  return callJson<unknown>(path, body)
}

/** POST to the producer-declared `oauth/start` path. Server responds with
 *  JSON `{ bindingId, redirectUrl }`; the chat host opens redirectUrl in a
 *  popup and waits for the callback page's `nomik-oauth-callback` postMessage.
 *
 *  `bindingScope: 'workspace'` + `acknowledgedSharePersonalAccount` connect a
 *  user-token kind (Gmail) as a SHARED workspace binding — required for an
 *  agent to use it in an unattended workflow (D-CPB-19). The acknowledgment
 *  pre-satisfies the backend's loud-consent 412; the caller must have shown the
 *  consent UI first. */
export function startOauth(
  path: string,
  opts?: { subdomain?: string; bindingScope?: 'workspace' | 'principal'; acknowledgedSharePersonalAccount?: boolean },
): Promise<OauthStartResult> {
  const body: Record<string, unknown> = {}
  if (opts?.subdomain) body.subdomain = opts.subdomain
  if (opts?.bindingScope) body.bindingScope = opts.bindingScope
  if (opts?.acknowledgedSharePersonalAccount) body.acknowledgedSharePersonalAccount = true
  return callJson<OauthStartResult>(path, body)
}
