// The unauthenticated routes (mirrors the "Public" block + /auth/* aliases in
// App.tsx). On these, an anonymous visitor is the EXPECTED state — a follower of
// a password-reset or email-verify link is the canonical case. AuthProvider uses
// this to skip its /v1/auth/me → /v1/auth/refresh session bootstrap there, which
// would otherwise fire a guaranteed 401 + a 422 "Refresh token is required" on
// every visit. New public routes added to App.tsx should be added here too.
const PUBLIC_PATHS = new Set([
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/verify-email/confirm',
  '/sso/error',
])

export function isPublicAuthPath(pathname: string): boolean {
  // Tolerate a trailing slash and the `/auth/` alias prefix both shapes share.
  const path = pathname.replace(/\/+$/, '') || '/'
  const canonical = path.startsWith('/auth/') ? path.slice('/auth'.length) : path
  if (PUBLIC_PATHS.has(canonical)) return true
  // Invite-accept is public (token-bearing, handles signed-out inline signup).
  return canonical.startsWith('/invites/')
}
