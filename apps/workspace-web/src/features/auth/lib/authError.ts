import { AuthApiError } from '../api/authApi'

// Maps an auth-flow failure to a user-facing message + a kind the page can act
// on (e.g. show a "request a new link" CTA on an expired token, or a calm
// "service unreachable" instead of a raw network error). accounts-api throws
// AuthApiError (status + the server's specific detail); a thrown TypeError (no
// status) means the request never reached the server.
export type AuthErrorKind =
  | 'expired' // token-bearing link is invalid/expired (400) — recoverable via a fresh link
  | 'rate-limited' // 429 — too many attempts
  | 'unavailable' // network failure / 5xx — server unreachable
  | 'invalid' // 401/403/422 — bad credentials or input; surface the server's reason

export interface AuthErrorView {
  kind: AuthErrorKind
  message: string
}

export function describeAuthError(err: unknown): AuthErrorView {
  const status = err instanceof AuthApiError ? err.status : 0
  const serverMessage = err instanceof Error && err.message ? err.message : ''

  if (status === 429) {
    return { kind: 'rate-limited', message: 'Too many attempts. Wait a few minutes, then try again.' }
  }
  if (status === 0 || status >= 500) {
    return { kind: 'unavailable', message: "We couldn't reach the server. Check your connection and try again." }
  }
  if (status === 400) {
    // A 400 on a token-bearing flow (reset / verify) means the link is spent.
    return { kind: 'expired', message: serverMessage || 'This link is invalid or has expired. Request a new one.' }
  }
  // 401 / 403 / 422 — the server told us exactly what was wrong; show it.
  return { kind: 'invalid', message: serverMessage || 'Something went wrong. Please try again.' }
}
