import { useAuthStore } from './stores/authStore'

/** The human operator's identity = the authenticated user's id ('' when not logged in). */
export const getOperatorId = (): string => useAuthStore.getState().user?.id ?? ''

/** The human operator's display label = display_name, falling back to email. Empty when not logged in. */
export const getOperatorLabel = (): string => {
  const u = useAuthStore.getState().user
  return u?.display_name?.trim() || u?.email || ''
}
