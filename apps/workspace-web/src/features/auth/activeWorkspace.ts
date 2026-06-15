// Active workspace id — the single value that scopes every backend call
// (X-Workspace-Id header). Persisted to localStorage so it survives reloads
// and is shared across tabs on this origin. Seeded by:
//   - the SSO handoff from console-web (`#sso_ws=<id>` on /agents entry), or
//   - the explicit `?workspace=<id>` URL param (D45 selector), or
//   - whichever workspace the user last visited (URL `:wsId` mirror).
//
// Reads are synchronous (used outside React in REST clients via withAuth()).

import { useEffect, useState } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

const STORAGE_KEY = STORAGE_KEYS.activeWorkspace

export function getActiveWorkspaceId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

// Qualify a per-channel/per-scope client-state key (localStorage maps, draft scopes) with the active
// workspace. Same rule the query-key factory enforces for the server cache: the workspace id is part
// of the identity of any workspace-scoped client state. Channel ids are only unique WITHIN a
// workspace — the global channel is the shared literal 'global' in every one — so a map keyed by the
// bare scope hands workspace B the unread/divider/draft state typed in workspace A. Outside a
// workspace (no active id) the bare scope is returned unchanged.
export function workspaceScopedKey(scope: string, workspaceId = getActiveWorkspaceId()): string {
  return workspaceId ? `${workspaceId}/${scope}` : scope
}

export function setActiveWorkspaceId(id: string | null): void {
  if (typeof window === 'undefined') return
  if (getActiveWorkspaceId() === id) return // dedupe — avoid spurious re-renders
  try {
    if (id) window.localStorage.setItem(STORAGE_KEY, id)
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage unavailable (private mode, quota) — request will fall back to
    // unscoped and the backend will 400 with a clear "missing workspace" error.
  }
  // localStorage 'storage' events fire only on OTHER tabs; the writer tab
  // needs its own dispatch so useActiveWorkspaceId subscribers here repaint.
  window.dispatchEvent(new CustomEvent('active-workspace-changed', { detail: id }))
}

// Subscribe to changes from any source (writer tab, sibling tab, manual
// storage mutation). Returns the current value and re-renders on change so
// React hooks gated on `active_workspace_id` (useFleetRoster, the inbox
// poller) repaint as soon as the SSO handoff or picker seeds a value.
export function useActiveWorkspaceId(): string | null {
  const [id, setId] = useState<string | null>(() => getActiveWorkspaceId())
  useEffect(() => {
    const sync = (): void => setId(getActiveWorkspaceId())
    const onStorage = (e: StorageEvent): void => {
      if (e.key === STORAGE_KEY || e.key === null) sync()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('active-workspace-changed', sync)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('active-workspace-changed', sync)
    }
  }, [])
  return id
}
