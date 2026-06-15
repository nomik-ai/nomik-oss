// 🟦 SHARED — `useWorkspaceStore` compatibility adapter.
//
// console-web exposes the active workspace through a zustand store
// (`useWorkspaceStore().currentWorkspace`). Every management page ported from
// console reads it that way. workspace-web's source of truth is different — the
// `:wsId` URL param mirrored into localStorage (`useActiveWorkspaceId`) plus the
// roster from `useMyWorkspaces`. This adapter bridges the two so ported pages
// drop in unchanged: same `{ currentWorkspace }` shape, resolved from
// workspace-web's real state.
//
// WorkspaceLayout gates rendering until the active id is present in the roster,
// so inside any workspace-scoped route `find` resolves the full object; the
// `{ id }` fallback only covers the one-tick gate window.

import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import type { WorkspaceSummary } from '@/features/member-context/api/memberContextApi'

export interface WorkspaceStoreState {
  currentWorkspace: WorkspaceSummary | null
}

// console-web's store is zustand, so ported pages use BOTH call shapes:
//   const { currentWorkspace } = useWorkspaceStore()              // object
//   const id = useWorkspaceStore((s) => s.currentWorkspace?.id)   // selector
// Support both via overload — the selector branch mirrors zustand's signature.
export function useWorkspaceStore(): WorkspaceStoreState
export function useWorkspaceStore<T>(selector: (s: WorkspaceStoreState) => T): T
export function useWorkspaceStore<T>(
  selector?: (s: WorkspaceStoreState) => T,
): T | WorkspaceStoreState {
  const activeId = useActiveWorkspaceId()
  const { data: workspaces } = useMyWorkspaces()
  const currentWorkspace: WorkspaceSummary | null = !activeId
    ? null
    // `kind: 'team'` is a neutral transient default for the one-tick gate window; the real row
    // (with its true kind) resolves the moment the roster loads.
    : (workspaces?.find((w) => w.id === activeId) ?? { id: activeId, name: '', kind: 'team' })
  const state: WorkspaceStoreState = { currentWorkspace }
  return selector ? selector(state) : state
}
