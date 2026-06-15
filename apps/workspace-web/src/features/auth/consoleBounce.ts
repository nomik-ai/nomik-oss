// Redirect-to-sign-in helper. Native auth lives IN workspace-web now (no
// cross-app bounce to console), so an unauthenticated request — or a refresh
// that failed — sends the user to the local /login route.
//
// Loop throttle: if we redirect to /login and come right back without a session
// (auth service down), don't ping-pong forever. We record each redirect in
// sessionStorage and refuse a second within BOUNCE_WINDOW_MS — the caller
// surfaces an "auth unreachable" UI instead. (The export names keep the legacy
// `*Bounce*` spelling so the call sites in fetchAuthed / ProfileMenu / LoginPage
// stay untouched.)

import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { isPublicAuthPath } from './lib/publicRoutes'

const BOUNCE_KEY = STORAGE_KEYS.ssoBounceAttempts
const BOUNCE_WINDOW_MS = 10_000
const BOUNCE_MAX = 1

function recordBounceAttempt(): boolean {
  try {
    const now = Date.now()
    const raw = sessionStorage.getItem(BOUNCE_KEY)
    const arr: number[] = raw ? JSON.parse(raw) : []
    const fresh = arr.filter((t) => now - t < BOUNCE_WINDOW_MS)
    fresh.push(now)
    sessionStorage.setItem(BOUNCE_KEY, JSON.stringify(fresh))
    return fresh.length > BOUNCE_MAX
  } catch {
    return false
  }
}

/** Reset the bounce counter — call once a session is successfully restored
 *  (so a legitimate later auth failure isn't blocked by stale attempts). */
export function clearBounceTracking(): void {
  try { sessionStorage.removeItem(BOUNCE_KEY) } catch { /* noop */ }
}

/** Send the user to the sign-in page. Native auth now lives IN workspace-web
 *  (no cross-app bounce to console), so this redirects to the local `/login`
 *  route, preserving where they were as `?from=` so post-login can return.
 *  Name + signature kept for the existing callers (fetchAuthed on refresh-fail,
 *  ProtectedRoute). The throttle still guards against any redirect loop. */
export function bounceToConsoleLogin(returnTo?: string): boolean {
  if (typeof window === 'undefined') return false
  // Already on the login page — nothing to do (and don't burn a throttle slot).
  if (window.location.pathname.startsWith('/login')) return true
  // On a PUBLIC auth route (reset-password / verify-email / register / invite),
  // an anonymous visitor is the EXPECTED state. A background authed probe mounted
  // app-wide (e.g. the push-config check in PushPermissionPrompt) that 401s and
  // then fails to refresh must NOT hijack the page and replace it with /login —
  // that's exactly what dropped a user following a password-reset link onto the
  // login form instead of the reset form. The page handles its own auth.
  if (isPublicAuthPath(window.location.pathname)) return false
  const throttled = recordBounceAttempt()
  if (throttled) {
    window.dispatchEvent(new CustomEvent('sso-bounce-blocked'))
    return false
  }
  const here = returnTo ?? `${window.location.pathname}${window.location.search}`
  window.location.replace(`/login?from=${encodeURIComponent(here)}`)
  return true
}
