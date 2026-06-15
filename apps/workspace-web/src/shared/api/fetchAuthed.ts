import { useAuthStore } from '@/features/auth/stores/authStore'
import { bounceToConsoleLogin } from '@/features/auth/consoleBounce'
import { runtimeConfig } from '@/lib/runtimeConfig'
import { serviceForPath, type BackendService } from '@/shared/api/apiRoutes'

// Silent refresh + bounce-on-failure wrapper for `fetch`. Installed as a one-
// time global shim at app boot (see `installAuthedFetch` below) so every
// existing `fetch(...)` call site inherits the behavior without touching
// dozens of API clients:
//
//   1. Fire the request.
//   2. On 401, run the refresh-token endpoint once (concurrent 401s coalesce
//      into a single in-flight refresh).
//   3. If refresh succeeds, rewrite the Authorization header on the retry
//      with the fresh access token and re-issue. Other headers passthrough.
//   4. If refresh fails, bounce the user through console-web's /auth/login
//      with a sso_return back to the current workspace-web URL.
//
// The `/v1/auth/*` endpoints (login/register/refresh/logout/me) bypass the
// wrapper — we never want a refresh call to recurse through itself.

const AUTH_BYPASS_RE = /\/v1\/auth\/(login|register|refresh|logout|logout-all|me)\b/

// Production has NO Vite dev proxy — the bundle is static files behind nginx, so a
// relative `fetch('/v1/workspaces')` would hit the SPA host (app.nomik.ai) and get
// index.html back. So rewrite each relative API path to its absolute backend origin.
// WHICH backend owns a path is the SINGLE SOURCE OF TRUTH in apiRoutes.ts, shared with
// the Vite dev proxy so the two can't drift (that drift was the Suite/Cost prod outage).
// The origin per service comes from runtimeConfig (set per-tier by nginx-entrypoint.sh
// from container env at startup — same image works on staging + prod, see
// docs/specs/FRONTEND-RUNTIME-CONFIG.md; in local dev it falls back to VITE_* then to a
// localhost port). The rewritten origins are our own *.nomik backends (CORS allows this
// origin + credentials), so they still get the cookie + 401-refresh.
const SERVICE_ORIGIN: Record<BackendService, string> = {
  accounts: runtimeConfig.accountsApiUrl,
  agents: runtimeConfig.agentsApiUrl,
  workspaces: runtimeConfig.workspacesApiUrl,
  runtime: runtimeConfig.runtimeApiUrl,
}
const BACKEND_ORIGINS: readonly string[] = Object.values(SERVICE_ORIGIN)

function rawUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

// Map a relative API path to its absolute backend origin. No-op (returns the path) for
// unknown paths or when the service origin is unset.
function toBackend(path: string): string {
  const service = serviceForPath(path)
  if (!service) return path
  const origin = SERVICE_ORIGIN[service]
  return origin ? origin + path : path
}

// Returns the request to actually issue + whether it targets OUR API (→ cookie + refresh).
// Relative `/v1/*` and `/api/sandbox/*` get rewritten to their backend origin; absolute
// URLs are "ours" only if same-origin or a known backend origin (third-party SDKs like
// livekit-client pass through untouched — see withCredentials note below).
function resolveTarget(input: RequestInfo | URL): { target: RequestInfo | URL; ours: boolean } {
  const raw = rawUrl(input)
  if (raw.startsWith('/v1/') || raw.startsWith('/api/sandbox')) {
    const abs = toBackend(raw)
    if (abs === raw) return { target: input, ours: true } // dev: relative → Vite proxy
    const target =
      typeof input === 'string' ? abs : input instanceof URL ? new URL(abs) : new Request(abs, input)
    return { target, ours: true }
  }
  try {
    const u = new URL(raw, window.location.origin)
    if (u.origin === window.location.origin) return { target: input, ours: true }
    return { target: input, ours: BACKEND_ORIGINS.some((origin) => origin && raw.startsWith(origin)) }
  } catch {
    return { target: input, ours: true }
  }
}

let refreshInFlight: Promise<boolean> | null = null
async function refreshOnce(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      try {
        // refresh() rotates the cookie server-side; success = it didn't throw.
        await useAuthStore.getState().refresh()
        return true
      } catch {
        return false
      } finally {
        setTimeout(() => { refreshInFlight = null }, 0)
      }
    })()
  }
  return refreshInFlight
}

function bypassUrl(input: RequestInfo | URL): boolean {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  return AUTH_BYPASS_RE.test(url)
}

// BFF (topology B2): the credential is the httpOnly session cookie — ensure
// every request sends it. No Authorization header to manage.
function withCredentials(init: RequestInit | undefined): RequestInit {
  return { ...(init ?? {}), credentials: 'include' }
}

// Note on credentials: only OUR API gets `credentials:'include'` + 401-refresh.
// Third-party cross-origin requests (e.g. livekit-client → https://*.livekit.cloud)
// pass through UNTOUCHED — forcing credentials on them triggers a CORS preflight that
// external CDNs reject (no Access-Control-Allow-Credentials), spamming the console and
// breaking third-party SDKs. `resolveTarget` classifies "ours" vs third-party.

let installed = false

export function installAuthedFetch(): void {
  if (installed || typeof window === 'undefined') return
  installed = true

  const original = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { target, ours } = resolveTarget(input)
    // Third-party (third-party SDKs like livekit-client) → native fetch, untouched.
    if (!ours) return original(input, init)
    if (bypassUrl(target)) return original(target, withCredentials(init))

    const first = await original(target, withCredentials(init))
    if (first.status !== 401 && first.status !== 403) return first

    // 403 recovery is narrow: only an identity-class stale principal
    // (human_only_primitive / agent_forbidden) — the thing that strands a user on
    // an old token — gets a refresh-retry. Genuine 403s (role / tenancy / capability)
    // a refresh can't fix, so pass them straight through (no retry, no bounce).
    if (first.status === 403) {
      const code = await first.clone().json()
        .then((b) => (b as { code?: string } | null)?.code)
        .catch(() => undefined)
      if (code !== 'human_only_primitive' && code !== 'agent_forbidden') return first
    }

    const ok = await refreshOnce()
    if (!ok) {
      bounceToConsoleLogin()
      return first
    }
    // Refresh rotated the session cookie server-side; re-issue with the fresh
    // cookie (sent automatically). Caller's headers/body are untouched.
    return original(target, withCredentials(init))
  }
}
