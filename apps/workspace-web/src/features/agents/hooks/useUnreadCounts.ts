import { useCallback, useEffect, useState } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { getOperatorId } from '@/features/auth/operator'
import { useActiveWorkspaceId, workspaceScopedKey } from '@/features/auth/activeWorkspace'

const KEY = STORAGE_KEYS.unread

function load(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{}')
  } catch {
    return {}
  }
}

function save(map: Record<string, number>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(map))
  } catch {
    /* storage unavailable — unread is best-effort */
  }
}

// Per-channel unread state, persisted to localStorage. The open channel is marked read on select;
// a channel is unread when its lastMessageAt is newer than the last time it was read. Read-times are
// keyed by workspace-scoped channel id (workspaceScopedKey) so the global channel's shared 'global'
// id doesn't carry one workspace's read state into another's #general.
export function useUnreadCounts(selectedChannelId: string) {
  const workspaceId = useActiveWorkspaceId()
  const [readMap, setReadMap] = useState<Record<string, number>>(load)

  useEffect(() => {
    setReadMap((prev) => {
      const next = { ...prev, [workspaceScopedKey(selectedChannelId, workspaceId)]: Date.now() }
      save(next)
      return next
    })
  }, [selectedChannelId, workspaceId])

  const isUnread = useCallback(
    (channelId: string, lastMessageAt?: string) => {
      if (channelId === selectedChannelId || !lastMessageAt) return false
      const last = readMap[workspaceScopedKey(channelId, workspaceId)] ?? 0
      return new Date(lastMessageAt).getTime() > last
    },
    [readMap, selectedChannelId, workspaceId]
  )

  // Unread message count for a channel, from the backend's recent-activity window (≤10) vs the
  // viewer's last-read time. Capped by that window (the UI renders "9+" beyond it). A channel the
  // viewer has never opened has no stored read-time → count 0 (the `isUnread` dot still flags it);
  // we don't fabricate a number for a channel whose read state we don't know.
  const unreadCount = useCallback(
    (channelId: string, recentActivity?: { at: string; from: string }[]) => {
      if (channelId === selectedChannelId || !recentActivity?.length) return 0
      const last = readMap[workspaceScopedKey(channelId, workspaceId)]
      if (last === undefined) return 0
      const me = getOperatorId()
      let n = 0
      for (const a of recentActivity) if (a.from !== me && new Date(a.at).getTime() > last) n++
      return n
    },
    [readMap, selectedChannelId, workspaceId]
  )

  return { isUnread, unreadCount }
}
