// Auth types shared across the workspace-web auth stack. Mirrors the accounts-api shape
// (snake_case fields on the user) and matches console-web so both UIs speak the same contract.

export interface User {
  id: string
  email: string
  display_name: string
  avatar_url?: string
  role: string
  // NOTE: accounts-api's login + /auth/me responses actually send the verified/active flags in
  // camelCase (`isEmailVerified` / `isActive`) — the snake_case `email_verified` / `is_active` below
  // are dead contract-drift (never populated). Read `isEmailVerified`. DEEP-AUDIT §re-verify P1-1.
  isEmailVerified?: boolean
  email_verified?: boolean
  is_active?: boolean
  created_at?: string
  updated_at?: string
}

export interface AuthTokens {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

export interface LoginCredentials {
  email: string
  password: string
}

export interface LoginResponse {
  user: User
  tokens: AuthTokens
}

export interface RegistrationData {
  email: string
  password: string
  display_name: string
}

export interface RegistrationResponse {
  user: User
  tokens?: AuthTokens
}

export interface AuthState {
  user: User | null
  isAuthenticated: boolean
  isLoading: boolean
  login: (credentials: LoginCredentials) => Promise<LoginResponse>
  register: (data: RegistrationData) => Promise<RegistrationResponse>
  logout: () => Promise<void>
  /** Wipe local auth state with NO server round-trip — used when we already know
   *  the session is dead (a refresh that 401'd), so we don't POST /logout to a
   *  cookie the server has already invalidated. */
  clearSession: () => void
  refresh: () => Promise<void>
}
