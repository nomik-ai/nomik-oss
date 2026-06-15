import { setActiveWorkspaceId } from './activeWorkspace'

export interface SsoHandoffResult {
  /** True if a workspace hint was found (and consumed). */
  consumed: boolean
  /** The workspace id from `#sso_ws=` (fragment) or `?sso_ws=` (query), if any. */
  workspaceId: string | null
}

// BFF (topology B2, docs/specs/SESSION-MANAGEMENT.md §6.0): the session is the
// shared httpOnly cookie (scoped so both console + workspace receive it), so the
// console no longer hands off any TOKEN — only the active workspace id as
// `#sso_ws=<id>` (or `?sso_ws=` for entry-route deep links). We set the active
// workspace and strip the param; AuthProvider then validates the cookie via
// /v1/auth/me. Cross-user stale-cache safety is handled there: AuthProvider
// compares the resolved user id against the persisted one and calls
// purgeIdentityCache() on a mismatch, and clearSession() purges on logout — so a
// handoff that swaps users on this browser never serves the prior user's cache.
export function consumeSsoHandoff(): SsoHandoffResult {
  if (typeof window === 'undefined') return { consumed: false, workspaceId: null }
  const hash = window.location.hash ? new URLSearchParams(window.location.hash.slice(1)) : null
  const query = new URLSearchParams(window.location.search)

  const ws = hash?.get('sso_ws') ?? query.get('sso_ws') ?? null
  if (ws) setActiveWorkspaceId(ws)

  // Strip the sso_ws param from the URL so it doesn't linger in history/links.
  if (hash?.has('sso_ws') || query.has('sso_ws')) {
    query.delete('sso_ws')
    const search = query.toString()
    const clean = window.location.pathname + (search ? `?${search}` : '')
    window.history.replaceState(null, '', clean)
  }

  return { consumed: Boolean(ws), workspaceId: ws }
}
