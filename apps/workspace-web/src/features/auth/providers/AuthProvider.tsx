import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button, Card, Icon } from '@nomik/ui'
import { useAuthStore } from '../stores/authStore'
import { authApi, AuthApiError } from '../api/authApi'
import { consumeSsoHandoff } from '../ssoHandoff'
import { clearBounceTracking } from '../consoleBounce'
import { isPublicAuthPath } from '../lib/publicRoutes'
import { purgeIdentityCache } from '@/shared/lib/queryClient'

interface AuthProviderProps {
  children: React.ReactNode
}

// On mount, if a token was persisted, validate it against /v1/auth/me before rendering protected
// routes. The operator identity is read live from the store (see features/auth/operator.ts).
//
// IMPORTANT — only a real auth failure (401/403) clears the session. Transient
// upstream errors (5xx, network) surface as a "service unavailable" screen and
// LEAVE the persisted token alone. Treating them the same as 401 (the prior
// behaviour) caused an SSO redirect loop whenever accounts-api flapped during
// dev: validate → 502 → logout → bounce to console → SSO handoff → back →
// validate → 502 → … repeat. The bounce throttle in `consoleBounce.ts` is a
// backstop; this is the root-cause fix.
export function AuthProvider({ children }: AuthProviderProps) {
  const [initializing, setInitializing] = useState(true)
  const [serviceError, setServiceError] = useState<string | null>(null)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  // G-SM-7 — proactively rotate the session cookie before the 30m access token
  // expires (mirrors console-web). The 401-in-fetchAuthed path is the reactive
  // safety net; this keeps long-idle tabs (and pure-WS surfaces with no REST
  // traffic) from going stale. Cross-tab single-flighted by the coordinator.
  useEffect(() => {
    if (!isAuthenticated) return
    const REFRESH_MS = 25 * 60 * 1000
    let last = Date.now()
    const rotate = () => {
      last = Date.now()
      void useAuthStore.getState().refresh().catch(() => { /* refresh() logs out on failure */ })
    }
    const id = setInterval(rotate, REFRESH_MS)
    // Background tabs throttle/suspend timers, so a long-idle tab can return past
    // the access TTL; refresh the instant it's refocused if we're due, before any
    // REST/WS call can 401 ("came back after hours and it just works").
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - last >= REFRESH_MS) rotate()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [isAuthenticated])

  useEffect(() => {
    let active = true

    const initialize = async () => {
      // A workspace hint may have been handed off from the console; the session
      // itself is the shared httpOnly cookie. Always validate it via /v1/auth/me
      // — succeeds iff the cookie is valid (BFF topology B2).
      consumeSsoHandoff()
      // Public auth routes (login / register / reset-password / verify-email /
      // sso-error / invite) don't require a session — someone following a
      // password-reset link is the canonical anonymous visitor. Validating here
      // just fires a guaranteed 401 on /v1/auth/me and then a 422 "Refresh token
      // is required" on /v1/auth/refresh. Skip the bootstrap: the persisted flag
      // still drives "already signed in → redirect away", and the first authed
      // call after navigating INTO the app validates the cookie for real.
      if (isPublicAuthPath(window.location.pathname)) {
        setInitializing(false)
        return
      }
      // The identity persisted from the last session (if any). If /v1/auth/me
      // resolves a DIFFERENT user — an SSO handoff swapped users on this same
      // browser without a logout — drop the previous identity's cached responses
      // before painting, so no transcripts/roster/records bleed across users.
      const prevUserId = useAuthStore.getState().user?.id ?? null

      try {
        const resolved = await authApi.validateSession()
        if (!active) return
        if (prevUserId && resolved.id !== prevUserId) void purgeIdentityCache()
        useAuthStore.setState({ user: resolved, isAuthenticated: true })
        // Validation succeeded — clear the SSO bounce throttle so a later,
        // unrelated 401 isn't blocked by stale attempts from this round trip.
        clearBounceTracking()
      } catch (err: unknown) {
        if (!active) return
        const status =
          err instanceof AuthApiError ? err.status : (err as { status?: number } | null)?.status
        if (status === 401 || status === 403) {
          // The 30m access cookie may simply have expired while the 24h refresh
          // cookie is still live — the common "came back after a break" case.
          // validateSession() uses a raw fetch (no 401-refresh interceptor), so
          // rotate ONCE and re-validate before giving up. Otherwise we'd logout
          // + bounce to console on every return visit past the access TTL, and a
          // stale console flag bounces us right back into the throttle UI
          // ("came right back without a session").
          try {
            await useAuthStore.getState().refresh()
            const resolved = await authApi.validateSession()
            if (!active) return
            if (prevUserId && resolved.id !== prevUserId) void purgeIdentityCache()
            useAuthStore.setState({ user: resolved, isAuthenticated: true })
            clearBounceTracking()
          } catch {
            // Refresh failed too — the session is genuinely dead. refresh()
            // already cleared local state, and a /logout POST off a dead cookie
            // just 401s, so clear once more (idempotent) and let the router
            // route to LoginPage, which bounces (throttled) to console.
            if (!active) return
            useAuthStore.getState().clearSession()
          }
        } else {
          // 5xx / network failure / unknown — accounts-api is down or the
          // proxy can't reach it. Do NOT logout (would trigger the SSO loop).
          // Surface a retry UI instead.
          const detail = err instanceof Error ? err.message : 'Auth service unavailable'
          setServiceError(detail)
        }
      } finally {
        if (active) setInitializing(false)
      }
    }

    initialize()
    return () => {
      active = false
    }
    // Run once on mount; the token is read fresh from the store inside.
  }, [])

  if (initializing) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-muted-foreground">
        Loading…
      </div>
    )
  }

  if (serviceError) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <Card padding="spacious" className="max-w-md w-full text-sm space-y-3">
          <div className="flex items-center gap-2">
            <Icon icon={AlertTriangle} size="md" className="text-warning" />
            <h1 className="text-base font-semibold">Auth service unavailable</h1>
          </div>
          <p className="text-muted-foreground">
            We couldn&apos;t reach the accounts API (<code className="text-xs">:3101</code>). Your
            session is still saved locally — bring the service up, then retry.
          </p>
          <p className="text-muted-foreground text-xs">{serviceError}</p>
          <div className="pt-1">
            <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
              Retry
            </Button>
          </div>
        </Card>
      </div>
    )
  }

  return <>{children}</>
}
