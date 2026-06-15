import { useSyncExternalStore } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

// Operator's per-thread read state (local, persisted) — a tiny external store so
// every ThreadFooter stays in sync without prop-drilling. A thread is "followed" once the operator
// opens it; unread = replies that arrived since the count they last saw (Slack's "N new replies").
const KEY = STORAGE_KEYS.threadReads
interface ThreadRead {
  readCount: number // replyCount the operator had seen when they last viewed the thread
  following: boolean
}
type State = Record<string, ThreadRead> // rootId -> read state

function load(): State {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{}')
  } catch {
    return {}
  }
}

let state: State = load()
const listeners = new Set<() => void>()

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    /* best-effort */
  }
}

// Mark a thread read up to `replyCount` and follow it. Called when the operator opens a thread and as
// replies stream in while it's open. No-op if nothing changed (keeps the store stable).
export function markThreadRead(rootId: string, replyCount: number) {
  const prev = state[rootId]
  if (prev?.following && prev.readCount >= replyCount) return
  state = { ...state, [rootId]: { readCount: Math.max(replyCount, prev?.readCount ?? 0), following: true } }
  persist()
  listeners.forEach((l) => l())
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

// Unread reply count for a thread: 0 unless the operator follows it; else replyCount − lastSeenCount.
export function useThreadUnread(rootId: string, replyCount: number): number {
  const get = () => state[rootId]
  const r = useSyncExternalStore(subscribe, get, get)
  if (!r || !r.following) return 0
  return Math.max(0, replyCount - r.readCount)
}

// Total unread across a set of threads (for the header "Threads" badge). Reactive to the read store.
export function useTotalThreadUnread(threads: Array<{ rootId: string; replyCount: number }>): number {
  const snap = useSyncExternalStore(subscribe, () => state, () => state)
  return threads.reduce((n, t) => {
    const r = snap[t.rootId]
    return n + (r?.following ? Math.max(0, t.replyCount - r.readCount) : 0)
  }, 0)
}
