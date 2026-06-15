// 🔌 Shared WebSocket pool — ONE underlying socket per URL, N consumers fan-in.
//
// Before this, every hook that called `useReconnectingWebSocket(sameUrl, …)`
// opened a fresh socket. The killer was `useApprovalState` — instantiated by
// every visible MessageRow that has an approval card — so a channel with 5
// approvals opened 5 sockets to `/api/sandbox/events`, plus 1 from useBoard,
// plus 1 from useEventStream if open, etc.
//
// The pool keys by URL. The first subscriber opens the socket; subsequent
// subscribers ride it. The socket closes when the LAST subscriber unsubscribes.
// Reconnect + auth-expired (4401) refresh logic lives in the pool — one
// authority per URL, not N-many independent retry loops.

import { useAuthStore } from '@/features/auth/stores/authStore'

const WS_AUTH_EXPIRED = 4401

export const BASE_RECONNECT_MS = 750
export const MAX_RECONNECT_MS = 30_000
export const MAX_ATTEMPTS = 10

export function computeBackoffMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(BASE_RECONNECT_MS * 2 ** (attempt - 1), MAX_RECONNECT_MS)
  const jitter = random() * exp * 0.25
  return exp + jitter
}

export type FrameListener = (frame: unknown) => void
export type ConnectedListener = (connected: boolean) => void

interface PoolEntry {
  url: string
  sock: WebSocket | null
  listeners: Set<FrameListener>
  connectedListeners: Set<ConnectedListener>
  reconnect: ReturnType<typeof setTimeout> | null
  attempt: number
  closing: boolean
  connected: boolean
}

const pool = new Map<string, PoolEntry>()

function fanFrame(entry: PoolEntry, frame: unknown): void {
  for (const l of entry.listeners) {
    try { l(frame) } catch { /* one bad subscriber must not silence others */ }
  }
}

function fanConnected(entry: PoolEntry, connected: boolean): void {
  if (entry.connected === connected) return
  entry.connected = connected
  for (const l of entry.connectedListeners) {
    try { l(connected) } catch { /* ignore */ }
  }
}

function connectEntry(entry: PoolEntry): void {
  if (entry.closing) return
  if (entry.sock) return
  const sock = new WebSocket(entry.url)
  entry.sock = sock
  sock.onopen = () => {
    if (entry.sock !== sock) return // replaced before open
    entry.attempt = 0
    fanConnected(entry, true)
  }
  sock.onmessage = (ev) => {
    if (entry.sock !== sock) return
    let frame: unknown
    try { frame = JSON.parse(ev.data) } catch { return /* malformed */ }
    fanFrame(entry, frame)
  }
  sock.onclose = (ev) => {
    if (entry.sock !== sock) return
    entry.sock = null
    fanConnected(entry, false)
    if (entry.closing) return
    if (ev.code === WS_AUTH_EXPIRED) {
      // Refresh the session cookie THEN reconnect. If refresh itself 401s, the
      // auth store bounces to login — don't loop blindly.
      void useAuthStore.getState().refresh().then(() => scheduleReconnect(entry)).catch(() => { /* logged out */ })
      return
    }
    scheduleReconnect(entry)
  }
}

function scheduleReconnect(entry: PoolEntry): void {
  if (entry.closing) return
  entry.attempt += 1
  if (entry.attempt > MAX_ATTEMPTS) return // give up — operator reload retries
  if (entry.reconnect) clearTimeout(entry.reconnect)
  entry.reconnect = setTimeout(() => {
    entry.reconnect = null
    connectEntry(entry)
  }, computeBackoffMs(entry.attempt))
}

function teardownEntry(entry: PoolEntry): void {
  entry.closing = true
  if (entry.reconnect) {
    clearTimeout(entry.reconnect)
    entry.reconnect = null
  }
  const sock = entry.sock
  entry.sock = null
  if (!sock) return
  sock.onclose = sock.onmessage = null
  if (sock.readyState === WebSocket.CONNECTING) {
    sock.onopen = () => sock.close()
  } else {
    sock.onopen = null
    sock.close()
  }
}

/**
 * Subscribe to a shared WebSocket for `url`. The first subscriber opens the
 * socket; subsequent subscribers ride it. The socket closes when the last
 * subscriber unsubscribes.
 *
 * Returns an unsubscribe function. Pass `onConnected` for connection-state
 * updates (used by the connected-badge UI).
 */
export function subscribeSharedWebSocket(
  url: string,
  onFrame: FrameListener,
  onConnected?: ConnectedListener,
): () => void {
  let entry = pool.get(url)
  if (!entry) {
    entry = {
      url,
      sock: null,
      listeners: new Set(),
      connectedListeners: new Set(),
      reconnect: null,
      attempt: 0,
      closing: false,
      connected: false,
    }
    pool.set(url, entry)
  } else if (entry.closing) {
    // The previous tenant tore down and we beat its `setTimeout(0)` flush —
    // resurrect by clearing the closing flag and reconnecting.
    entry.closing = false
  }

  entry.listeners.add(onFrame)
  if (onConnected) {
    entry.connectedListeners.add(onConnected)
    // Sync current state immediately so new subscribers don't sit at false
    // until the next reconnect cycle.
    try { onConnected(entry.connected) } catch { /* ignore */ }
  }

  // First subscriber on this URL — open the socket.
  if (entry.listeners.size === 1 && !entry.sock && !entry.reconnect) {
    connectEntry(entry)
  }

  return () => {
    entry!.listeners.delete(onFrame)
    if (onConnected) entry!.connectedListeners.delete(onConnected)
    if (entry!.listeners.size === 0 && entry!.connectedListeners.size === 0) {
      teardownEntry(entry!)
      pool.delete(url)
    }
  }
}

// Test/inspection helpers — `__pool` exposed read-only for unit tests to count
// active sockets. Not exported via the package index.
export function __poolSize(): number { return pool.size }
export function __poolEntry(url: string): { listeners: number; connected: boolean } | undefined {
  const e = pool.get(url)
  return e ? { listeners: e.listeners.size, connected: e.connected } : undefined
}
/** Test-only — drop every entry so beforeEach starts clean. */
export function __resetPool(): void {
  for (const entry of pool.values()) {
    teardownEntry(entry)
  }
  pool.clear()
}
