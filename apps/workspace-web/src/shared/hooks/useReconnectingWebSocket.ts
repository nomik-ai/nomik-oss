import { useEffect, useRef, useState } from 'react'
import { subscribeSharedWebSocket } from '@/shared/lib/sharedWebSocket'

// Re-exported so the existing test in test/useReconnectingWebSocket.test.ts
// (which imports them) keeps compiling. The actual implementations live in
// the shared pool module — this hook is a thin React adapter on top.
export { BASE_RECONNECT_MS, MAX_RECONNECT_MS, MAX_ATTEMPTS, computeBackoffMs } from '@/shared/lib/sharedWebSocket'

/**
 * Thin React wrapper around the shared WebSocket pool. Multiple hooks calling
 * this with the SAME `url` share ONE underlying socket — the source of the
 * "way too many WebSocket connections" complaint was N independent hooks each
 * opening their own socket to `/api/sandbox/events` (one per visible approval
 * card + one per board sub + one per profile + one per events view). With the
 * pool, that collapses to ONE.
 *
 * Reconnect, backoff, jitter, auth-expired (4401) refresh — all owned by the
 * pool. Cleanup unsubscribes; the socket closes only when the LAST subscriber
 * leaves.
 *
 * `onFrame` is read through a ref so changing it never reopens the socket —
 * only the `url` does (pass `null` to stay closed).
 */
export function useReconnectingWebSocket(
  url: string | null,
  onFrame: (frame: unknown) => void
): { connected: boolean } {
  const [connected, setConnected] = useState(false)
  const onFrameRef = useRef(onFrame)
  onFrameRef.current = onFrame

  useEffect(() => {
    if (!url) { setConnected(false); return }
    const unsub = subscribeSharedWebSocket(
      url,
      (frame) => onFrameRef.current(frame),
      setConnected,
    )
    return unsub
  }, [url])

  return { connected }
}
