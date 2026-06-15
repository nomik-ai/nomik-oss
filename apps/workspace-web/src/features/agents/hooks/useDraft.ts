import { useCallback, useSyncExternalStore } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { useActiveWorkspaceId, workspaceScopedKey } from '@/features/auth/activeWorkspace'
import { agentMessagingApi } from '../api/agent-messaging-api'

// Per-scope unsent composer text. Local-first: every keystroke writes localStorage immediately (so a
// draft survives a refresh), and a debounced PUT mirrors it to the server (so it follows the operator
// across sessions/devices). A tiny external store keeps every composer for the same scope in sync.
// Scope = a workspace-scoped channelId (workspaceScopedKey), or `${channelId}:t:${rootId}` for a
// thread reply — the workspace prefix keeps the global channel's shared 'global' scope from leaking
// one workspace's unsent draft into another's #general composer.

interface Draft {
  text: string
  updatedAt: number
}

const KEY = STORAGE_KEYS.drafts
const SYNC_DEBOUNCE_MS = 750

type State = Record<string, Draft> // scope -> draft

function load(): State {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{}')
  } catch {
    return {}
  }
}

let state: State = load()
const listeners = new Set<() => void>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    /* storage unavailable — drafts degrade to the server tier */
  }
}

function emit() {
  listeners.forEach((l) => l())
}

// Push one scope to the server (or clear it if empty). Best-effort: a failed sync just leaves the
// local copy authoritative, and the next edit/flush retries.
function syncToServer(scope: string) {
  const d = state[scope]
  if (d?.text) agentMessagingApi.putDraft(scope, d.text, d.updatedAt).catch(() => {})
  else agentMessagingApi.deleteDraft(scope).catch(() => {})
}

function scheduleSync(scope: string) {
  const existing = timers.get(scope)
  if (existing) clearTimeout(existing)
  timers.set(scope, setTimeout(() => { timers.delete(scope); syncToServer(scope) }, SYNC_DEBOUNCE_MS))
}

function setDraftText(scope: string, text: string) {
  if (text) state = { ...state, [scope]: { text, updatedAt: Date.now() } }
  else { const next = { ...state }; delete next[scope]; state = next }
  persist()
  emit()
  scheduleSync(scope)
}

function clearDraftScope(scope: string) {
  const next = { ...state }
  delete next[scope]
  state = next
  persist()
  emit()
  const t = timers.get(scope)
  if (t) { clearTimeout(t); timers.delete(scope) }
  agentMessagingApi.deleteDraft(scope).catch(() => {})
}

// Put back the text after a failed send (the composer clears optimistically on submit). No-op if the
// operator already started a new draft for the scope, so a retry never clobbers fresh text.
export function restoreDraft(scope: string, text: string) {
  if (!text || state[scope]?.text) return
  setDraftText(scope, text)
}

// Flush any pending debounced syncs immediately when the tab is backgrounded/closed, so a draft typed
// just before leaving still reaches the server for other devices.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const scope of [...timers.keys()]) syncToServer(scope)
    timers.clear()
  })
}

// One-shot hydrate from the server (call once on app mount). Merges by `updatedAt` — a newer server
// copy (typed on another device) wins; a newer local copy is kept.
let hydrated = false
export async function hydrateDrafts() {
  if (hydrated) return
  hydrated = true
  try {
    const server = await agentMessagingApi.listDrafts()
    const next = { ...state }
    let changed = false
    for (const d of server) {
      const local = next[d.scope]
      if (!local || d.updatedAt > local.updatedAt) {
        next[d.scope] = { text: d.text, updatedAt: d.updatedAt }
        changed = true
      }
    }
    if (changed) { state = next; persist(); emit() }
  } catch {
    hydrated = false // allow a later retry (e.g. transport was warming up)
  }
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useDraft(scopeRaw: string) {
  const scope = workspaceScopedKey(scopeRaw, useActiveWorkspaceId())
  const value = useSyncExternalStore(
    subscribe,
    () => state[scope]?.text ?? '',
    () => ''
  )
  const setValue = useCallback((text: string) => setDraftText(scope, text), [scope])
  const clear = useCallback(() => clearDraftScope(scope), [scope])
  return { value, setValue, clear }
}
