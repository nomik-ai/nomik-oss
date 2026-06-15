import { useCallback } from 'react'
import { useParams } from 'react-router'
import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'

// Build a workspace-scoped path. Reads :wsId from the URL when called inside the
// WorkspaceLayout. Outside a workspace route — the account shell (organizations,
// members, account), which the chrome now renders too (SHELL-AND-NAVIGATION.md
// v1.4) — there's no :wsId, so it falls back to the ACTIVE workspace (the last
// space you were in, persisted in localStorage). That's where the surface rail
// and ⌘K should take you back to, instead of building a broken `/workspaces//…`.
// Callers can still force a specific workspace with an explicit override.
export function useWorkspacePath(): (subpath: string, overrideWsId?: string) => string {
  const { wsId = '' } = useParams()
  return useCallback(
    (subpath: string, overrideWsId?: string) => {
      const id = overrideWsId ?? (wsId || getActiveWorkspaceId() || '')
      const clean = subpath.replace(/^\/+/, '')
      return `/workspaces/${id}${clean ? `/${clean}` : ''}`
    },
    [wsId],
  )
}

export function useWorkspaceId(): string {
  const { wsId = '' } = useParams()
  return wsId
}
