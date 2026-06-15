import type {
  AuthTokens,
  LoginCredentials,
  LoginResponse,
  RegistrationData,
  RegistrationResponse,
  User,
} from '@/shared/types/auth'
import { runtimeConfig } from '../../../lib/runtimeConfig'

// accounts-api auth surface. In dev runtimeConfig.accountsApiUrl falls back to
// localhost:3101 (or the Vite proxy via relative path when set empty). In prod it
// comes from /config.js (nginx-entrypoint writes from ACCOUNTS_API_URL env). The
// Vite dev proxy is bypassed when the value is absolute, so prod hits the real
// origin instead of the SPA host. credentials:'include' rides the cross-subdomain
// cookie (COOKIE_DOMAIN=.nomik.ai); accounts-api CORS allows this origin.
// Responses are { success, data, metadata } — we unwrap to `data`.
const BASE = `${runtimeConfig.accountsApiUrl}/v1/auth`

// AuthApiError preserves the HTTP status on the thrown error so callers
// (AuthProvider) can tell a real 401/403 (token bad → log out) apart from a
// transient 5xx / network blip (upstream down → wait, don't clear the session).
// Treating them the same was the root cause of the SSO redirect loop when
// accounts-api flapped during dev.
export class AuthApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'AuthApiError'
    this.status = status
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.success) {
    // RFC 9457 validation problems carry the actionable reason in errors[].message
    // (e.g. the password policy on /password-reset/confirm); `detail` is just the
    // generic title ("Invalid reset payload"). Prefer the field message so the
    // user sees WHY, not that something was wrong.
    const message =
      body?.errors?.[0]?.message ||
      body?.detail ||
      body?.error?.message ||
      `HTTP ${res.status}: ${res.statusText}`
    throw new AuthApiError(message, res.status)
  }
  return body.data as T
}

// BFF (topology B2): the session rides httpOnly cookies. Every call sends them
// with credentials:'include'; no Authorization header, no token args.
export const authApi = {
  login: async (credentials: LoginCredentials): Promise<LoginResponse> => {
    const res = await fetch(`${BASE}/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    return unwrap<LoginResponse>(res)
  },

  logout: async (): Promise<void> => {
    await fetch(`${BASE}/logout`, {
      method: 'POST',
      credentials: 'include',
    }).catch(() => undefined)
  },

  // Refresh token rides the path-scoped aw_rt cookie — no body. accounts-api
  // rotates and sets the fresh cookies on the response.
  refreshToken: async (): Promise<void> => {
    const res = await fetch(`${BASE}/refresh`, {
      method: 'POST',
      credentials: 'include',
    })
    await unwrap<{ tokens: AuthTokens }>(res)
  },

  validateSession: async (): Promise<User> => {
    const res = await fetch(`${BASE}/me`, { credentials: 'include' })
    const data = await unwrap<{ user: User }>(res)
    return data.user
  },

  // Update the operator's display name. Mirrors console-web's editor → PUT /v1/auth/profile.
  // accounts-api re-issues the display name into the JWT on the next refresh and mirrors it to
  // identity.principals, so chat labels + the DM panel converge on the new name.
  updateProfile: async (displayName: string): Promise<User> => {
    const res = await fetch(`${BASE}/profile`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName }),
    })
    const data = await unwrap<{ user: User }>(res)
    return data.user
  },

  // Avatar upload. Server-side magic-byte sniff + sharp resize + WebP
  // re-encode + cache-bust URL — same endpoint console-web uses. The blob
  // is the cropped 256×256 WebP from @nomik/ui's AvatarUploader.
  uploadAvatar: async (blob: Blob): Promise<User> => {
    const form = new FormData()
    form.append('avatar', blob, 'avatar.webp')
    const res = await fetch(`${BASE}/profile/avatar`, {
      method: 'POST',
      credentials: 'include',
      body: form,
    })
    const data = await unwrap<{ user: User }>(res)
    return data.user
  },

  // Create an account. accounts-api expects camelCase `displayName`. The session
  // cookies are set on the response (auto-login), same BFF flow as login.
  register: async (data: RegistrationData): Promise<RegistrationResponse> => {
    const res = await fetch(`${BASE}/register`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: data.email, password: data.password, displayName: data.display_name }),
    })
    return unwrap<RegistrationResponse>(res)
  },

  // Force-sign-out of EVERY session (this device + all others) by fanning the
  // user's active jtis to the Redis denylist server-side. Always 204; callers
  // still run the local state clear.
  logoutAll: async (): Promise<void> => {
    await fetch(`${BASE}/logout-all`, { method: 'POST', credentials: 'include' }).catch(() => undefined)
  },

  // Email verification — request needs an authed session ((re)send my own link);
  // confirm is public (token-bearing GET).
  requestEmailVerification: async (): Promise<{ sent?: boolean; alreadyVerified?: boolean }> => {
    const res = await fetch(`${BASE}/verify-email/request`, { method: 'POST', credentials: 'include' })
    return unwrap(res)
  },

  confirmEmailVerification: async (
    token: string,
  ): Promise<{ verified: boolean; user: { id: string; email: string; email_verified: boolean } }> => {
    const res = await fetch(`${BASE}/verify-email/confirm?token=${encodeURIComponent(token)}`, {
      credentials: 'include',
    })
    return unwrap(res)
  },

  // Password reset — request always returns 200 (anti-enumeration); confirm takes
  // the email-link token + the new password (public, token-bearing).
  requestPasswordReset: async (email: string): Promise<{ message?: string }> => {
    const res = await fetch(`${BASE}/password-reset/request`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    })
    return unwrap(res)
  },

  confirmPasswordReset: async (token: string, newPassword: string): Promise<{ reset: boolean }> => {
    const res = await fetch(`${BASE}/password-reset/confirm`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, newPassword }),
    })
    return unwrap(res)
  },
}
