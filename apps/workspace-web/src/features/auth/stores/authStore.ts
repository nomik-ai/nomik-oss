import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { authApi } from '../api/authApi'
import { coordinatedRefresh } from '../refreshCoordinator'
import type { AuthState, LoginCredentials, RegistrationData } from '@/shared/types/auth'
import { log } from '@/shared/lib/logger'
import { purgeIdentityCache } from '@/shared/lib/queryClient'

// Global auth state — BFF (topology B2, docs/specs/SESSION-MANAGEMENT.md §6.0).
// The session lives ENTIRELY in httpOnly cookies set by accounts-api; the browser
// holds NO token. We persist only the (non-secret) user profile + a flag for fast
// first paint — AuthProvider re-validates the cookie via /v1/auth/me on mount.
export const useAuthStore = create<AuthState>()(persist(
  (set, get) => ({
    user: null,
    isAuthenticated: false,
    isLoading: false,

    login: async (credentials: LoginCredentials) => {
      try {
        set({ isLoading: true })
        const { user, tokens } = await authApi.login(credentials)
        // Defensive identity boundary: if a DIFFERENT human signs in on a browser
        // that still holds a prior session's cache (a direct login that never
        // bounced through logout/clearSession or AuthProvider's mismatch guard),
        // drop the prior identity's cached responses before painting. Same-user
        // re-login is a no-op; purge is idempotent.
        const prevUserId = get().user?.id ?? null
        if (prevUserId && prevUserId !== user.id) void purgeIdentityCache()
        set({ user, isAuthenticated: true, isLoading: false })
        return { user, tokens }
      } catch (error) {
        set({ isLoading: false })
        throw error
      }
    },

    // Create an account. accounts-api sets the session cookies on the response
    // (auto-login), so we flip authenticated on success — same as login.
    register: async (data: RegistrationData) => {
      try {
        set({ isLoading: true })
        const result = await authApi.register(data)
        // Same identity boundary as login() — a prior user's cache may still be
        // resident if registration happens without a clean logout first.
        const prevUserId = get().user?.id ?? null
        if (prevUserId && prevUserId !== result.user.id) void purgeIdentityCache()
        set({ user: result.user, isAuthenticated: true, isLoading: false })
        return result
      } catch (error) {
        set({ isLoading: false })
        throw error
      }
    },

    // Tear down the session AND drop every cached response. clearSession is the
    // single choke point for "this identity is gone" (logout, a dead refresh,
    // AuthProvider giving up) — purging the React Query cache + the IndexedDB
    // snapshot here is what stops the next person to sign in on this browser from
    // being served the previous user's transcripts/roster/records at first paint.
    clearSession: () => {
      void purgeIdentityCache()
      set({ user: null, isAuthenticated: false, isLoading: false })
    },

    logout: async () => {
      try {
        await authApi.logout() // clears the session cookies server-side
      } catch (error) {
        log.error('Logout error:', error)
      } finally {
        get().clearSession()
      }
    },

    // Rotate the session via the cookie-borne refresh token (no body). On success
    // accounts-api set fresh cookies; nothing to store client-side. Wrapped in
    // the cross-tab coordinator so N tabs single-flight the call.
    refresh: async () => {
      try {
        await coordinatedRefresh(() => authApi.refreshToken())
      } catch (error) {
        // Refresh 401'd → the session is already dead server-side. Clear local
        // state only; POSTing /logout here would just bounce off a dead cookie
        // (401 + a noisy "Logout error" log). The redirect is driven by the
        // caller (fetchAuthed's bounce / ProtectedRoute reacting to the flag).
        get().clearSession()
        throw error
      }
    },
  }),
  {
    name: 'agentworkspace-auth',
    // Explicit storage — Zustand v5 still defaults to localStorage, but the
    // explicit form removes the SSR-detection branch that delayed writes in
    // some environments. See workspacePanelStore.ts for the same fix.
    storage: createJSONStorage(() => localStorage),
    partialize: (state) => ({
      user: state.user,
      isAuthenticated: state.isAuthenticated,
    }),
  }
))
