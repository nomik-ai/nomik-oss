import { useAuthStore } from '../stores/authStore'

// Thin convenience wrapper over the auth store for components that want the
// common slice (user + the login/logout/register actions). Session lifecycle
// (validate-on-reload, proactive refresh) is owned by AuthProvider — this hook
// deliberately does NOT run its own refresh loop.
export const useAuth = () => {
  const user = useAuthStore((s) => s.user)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const login = useAuthStore((s) => s.login)
  const logout = useAuthStore((s) => s.logout)
  const register = useAuthStore((s) => s.register)
  // True while AuthProvider's /v1/auth/me validate is in flight (flag set, user
  // not yet hydrated) — lets callers show a spinner instead of an unauth flash.
  const isLoading = isAuthenticated && !user
  return { user, isAuthenticated, isLoading, login, logout, register }
}
