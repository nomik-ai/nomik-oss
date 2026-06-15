// SINGLE SOURCE OF TRUTH for "which backend service owns a given API path prefix".
//
// The SPA reaches four backends (accounts / agents / workspaces / runtime). WHICH backend serves a
// path is encoded ONCE, here, and consumed by every layer that has to route a relative path:
//   • the prod fetch shim (shared/api/fetchAuthed.ts) — rewrites a relative `/v1/*` path to its
//     absolute backend origin, because in prod the bundle is static files behind nginx with NO proxy.
//   • the Vite dev proxy (vite.config.ts) — forwards a relative `/v1/*` path to the service's
//     localhost port.
//
// Deriving both from this one table is the fix for the class of bug where the two hand-written maps
// DRIFTED: a newly-added prefix (e.g. /v1/modules — the Suite "Couldn't load the suite" outage, and
// /v1/api/usage — the Cost dashboard) was added to the Vite proxy but not the prod shim. Dev fell
// through to the proxy and worked; prod fell through to the SPA host (app.nomik.ai), got index.html
// back, and `res.json()` failed. apiRoutes.test.ts fails CI if any relative API path used in the app
// is missing here, so the table can never silently fall behind the code again.
//
// PURE module — no imports, no browser globals, no `@/` alias — so vite.config.ts can import it at
// build time exactly the way runtime code does.

export type BackendService = 'accounts' | 'agents' | 'workspaces' | 'runtime'

export interface ApiRoute {
  /** Path prefix, matched at a word boundary (so `/v1/me` never swallows `/v1/members`). */
  readonly prefix: string
  /** The backend that serves this prefix. */
  readonly service: BackendService
  /** Dev proxy only: forward WebSocket/upgrade traffic. (SSE over plain HTTP does NOT need this.) */
  readonly ws?: boolean
}

// Every API path prefix the app fetches — raw-relative OR via a base-URL client. (Base-client calls
// are already absolute in prod so they don't strictly need the shim; listing them anyway keeps this
// the complete, authoritative map and lets the coverage test guard EVERY prefix uniformly.)
export const API_ROUTES: readonly ApiRoute[] = [
  { prefix: '/v1/auth', service: 'accounts' },
  { prefix: '/v1/me', service: 'accounts' },
  { prefix: '/v1/organizations', service: 'accounts' },
  { prefix: '/v1/agents', service: 'agents' },
  { prefix: '/v1/workspaces', service: 'workspaces', ws: true }, // WS-WORKFLOWS run-stream upgrade
  { prefix: '/v1/notifications', service: 'workspaces' },
  { prefix: '/v1/teams', service: 'workspaces' },
  { prefix: '/v1/invites', service: 'workspaces' },
  { prefix: '/v1/members', service: 'workspaces' },
  { prefix: '/v1/billing', service: 'workspaces' },
  { prefix: '/v1/voice', service: 'workspaces' },
  { prefix: '/v1/calls', service: 'workspaces' },
  { prefix: '/v1/modules', service: 'workspaces' }, // Suite marketplace
  { prefix: '/v1/api/usage', service: 'workspaces' }, // WS3 cost/usage (rollup + caps + SSE stream)
  { prefix: '/v1/api/trace', service: 'workspaces' }, // interaction-trace debugger (modules/trace · INTERACTION-TRACE.md)
  { prefix: '/api/sandbox', service: 'runtime', ws: true },
]

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Compiled matchers in declaration order. The `\b` boundary makes order irrelevant for the current
// set (no prefix is a word-prefix of another), but the iteration stays deterministic regardless.
const MATCHERS: ReadonlyArray<readonly [RegExp, BackendService]> = API_ROUTES.map(
  (r) => [new RegExp(`^${escapeRegExp(r.prefix)}\\b`), r.service] as const,
)

/** The backend service that owns `path`, or null when no route matches (caller leaves it alone). */
export function serviceForPath(path: string): BackendService | null {
  for (const [re, service] of MATCHERS) if (re.test(path)) return service
  return null
}

/** True when `path` is a known app API path (lets the shim/proxy decide whether to route it). */
export function isApiPath(path: string): boolean {
  return serviceForPath(path) !== null
}
