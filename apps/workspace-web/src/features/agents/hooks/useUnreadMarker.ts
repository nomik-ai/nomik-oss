import { useEffect, useRef, useState } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { getOperatorId } from '@/features/auth/operator'
import { useActiveWorkspaceId, workspaceScopedKey } from '@/features/auth/activeWorkspace'
import type { ChannelMessage } from '../types'
import { firstUnreadIdAt, latestSeenTime } from '../lib/unreadMarker'

const KEY = STORAGE_KEYS.readAt

function loadReadAt(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') } catch { return {} }
}
function persistReadAt(scopeKey: string, time: number) {
  try {
    const map = loadReadAt()
    if (map[scopeKey] === time) return
    map[scopeKey] = time
    localStorage.setItem(KEY, JSON.stringify(map))
  } catch { /* best-effort — the divider is non-essential */ }
}

// The "New messages" divider state for a chat surface — `scopeKey` is a channel/DM id, or a thread's
// `<channel>:t:<root>` key, so ONE hook drives the divider everywhere.
//
// Slack model: SNAPSHOT the boundary once, on the scope's first SETTLED page (its own fresh data, not
// react-query's keepPreviousData placeholder or a revalidating stale cache), then FREEZE it for the
// whole visit. No mid-visit "advance while at the bottom" — that was the bug: a small unread run made
// landing at the divider read as "at the bottom", which advanced the read-time and cleared the line.
// On LEAVE we persist "read up to the latest loaded message", so the next visit's boundary is fresh.
//
// The snapshot is taken SYNCHRONOUSLY during render (the "adjust state when a prop changes" React
// pattern) the first frame `settled` is true — so the divider index is correct in the same commit the
// list lands, and StickyList lands ON the divider instead of racing to the bottom.
export function useUnreadMarker(scopeKeyRaw: string, messages: ChannelMessage[], settled: boolean): { firstUnreadId: string | null; anchorTime: number | undefined } {
  // Workspace-scope the divider's identity + persisted read-time so the global channel's shared
  // 'global' scope doesn't carry one workspace's "new messages" line into another's #general. The
  // hook remounts on a workspace switch (WorkspaceLayout key={wsId}), so this id is stable per visit.
  const scopeKey = workspaceScopedKey(scopeKeyRaw, useActiveWorkspaceId())
  const [snap, setSnap] = useState<{ ch: string; ready: boolean; id: string | null; anchor: number | undefined }>(
    () => ({ ch: scopeKey, ready: false, id: null, anchor: loadReadAt()[scopeKey] }),
  )
  const latestRef = useRef<number | undefined>(undefined) // newest time seen this visit, for persist-on-leave
  const scopeRef = useRef(scopeKey)

  // Scope change → re-arm a fresh snapshot (synchronous, so this render already reflects the new scope).
  if (snap.ch !== scopeKey) setSnap({ ch: scopeKey, ready: false, id: null, anchor: loadReadAt()[scopeKey] })
  // First settled data for this scope → snapshot the boundary once, synchronously.
  else if (!snap.ready && settled && messages.length > 0) {
    const anchor = loadReadAt()[scopeKey]
    const id = anchor === undefined ? null : firstUnreadIdAt(messages, anchor, getOperatorId())
    setSnap({ ch: scopeKey, ready: true, id, anchor })
  }
  const firstUnreadId = snap.ch === scopeKey ? snap.id : null
  const anchorTime = snap.ch === scopeKey ? snap.anchor : loadReadAt()[scopeKey]

  // Persist the OUTGOING scope as read-up-to-latest on switch.
  useEffect(() => {
    const prev = scopeRef.current
    if (prev !== scopeKey) {
      if (latestRef.current !== undefined) persistReadAt(prev, latestRef.current)
      scopeRef.current = scopeKey
      latestRef.current = undefined
    }
  }, [scopeKey])

  // Track the high-water mark for persist-on-leave; seed a first-ever visit (no line; the next visit
  // gets a boundary). Only on settled data so we never persist a stale/placeholder page.
  useEffect(() => {
    if (!settled || messages.length === 0) return
    const latest = latestSeenTime(messages)
    if (latest === undefined) return
    latestRef.current = latest
    if (loadReadAt()[scopeKey] === undefined) persistReadAt(scopeKey, latest)
  }, [scopeKey, messages, settled])

  // Persist the last-viewed scope on unmount.
  useEffect(() => () => {
    if (latestRef.current !== undefined) persistReadAt(scopeRef.current, latestRef.current)
  }, [])

  return { firstUnreadId, anchorTime }
}
