// Cross-tab dial sync (D45). A dial PUT in tab A invalidates the
// `['member-context', ...]` query family in every other open tab on this
// origin so the operator sees the new dial without staleTime delay.
//
// Uses BroadcastChannel where available (every browser the app targets per
// CONTROL-PLANE.md §browser-matrix). Falls back to a `storage` event ping —
// `localStorage.setItem` of a synthetic key always reaches sibling tabs even
// in environments where BroadcastChannel is missing.

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

const CHANNEL_NAME = 'member-context'
const FALLBACK_KEY = STORAGE_KEYS.memberContextBroadcast

let channel: BroadcastChannel | null = null
function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined') return null
  if (channel) return channel
  if (typeof BroadcastChannel === 'undefined') return null
  channel = new BroadcastChannel(CHANNEL_NAME)
  return channel
}

export interface MemberContextChange {
  workspaceId: string | null
  at: number
}

export function publishMemberContextChange(workspaceId: string | null): void {
  if (typeof window === 'undefined') return
  const payload: MemberContextChange = { workspaceId, at: Date.now() }
  const ch = getChannel()
  if (ch) {
    ch.postMessage(payload)
    return
  }
  try {
    window.localStorage.setItem(FALLBACK_KEY, JSON.stringify(payload))
  } catch {
    // Storage unavailable — accept the cross-tab miss; same-tab path still
    // works via React Query's own invalidation.
  }
}

// Listen for changes from sibling tabs and invalidate the member-context
// query family so the dial repaints. Same-tab writes are handled by
// `useUpdatePreferences`'s own onSuccess — this is sibling-only.
export function useMemberContextBroadcast(): void {
  const qc = useQueryClient()
  useEffect(() => {
    // Scope to the workspace that actually changed (the payload carries it). The
    // member-context key is `['member-context', wsId]`, so the bare `['member-
    // context']` prefix refetched EVERY workspace's context in this tab — not
    // just the one whose dial moved in the sibling tab.
    const invalidate = (workspaceId: string | null): void => {
      void qc.invalidateQueries({ queryKey: ['member-context', workspaceId ?? ''] })
    }
    const ch = getChannel()
    if (ch) {
      const onMessage = (e: MessageEvent<MemberContextChange>): void => invalidate(e.data?.workspaceId ?? null)
      ch.addEventListener('message', onMessage)
      return () => ch.removeEventListener('message', onMessage)
    }
    const onStorage = (e: StorageEvent): void => {
      if (e.key !== FALLBACK_KEY || !e.newValue) return
      try {
        invalidate((JSON.parse(e.newValue) as MemberContextChange).workspaceId)
      } catch {
        /* malformed ping — ignore */
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [qc])
}
