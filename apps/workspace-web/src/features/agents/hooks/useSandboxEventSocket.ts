import { useCallback } from 'react'
import { wsUrl } from '@/shared/lib/ws'
import { useReconnectingWebSocket } from '@/shared/hooks/useReconnectingWebSocket'
import type { AgentEvent } from '../types'

/**
 * Live tap on the sandbox events firehose (WS /api/sandbox/events), shared by the event trace and the
 * work board. Reconnect + StrictMode-safe cleanup live in `useReconnectingWebSocket`; here we just
 * unwrap `{ type: 'event', event }` frames.
 */
export function useSandboxEventSocket(onEvent: (e: AgentEvent) => void, enabled = true): boolean {
  const onFrame = useCallback(
    (frame: unknown) => {
      const f = frame as { type?: string; event?: AgentEvent }
      if (f.type === 'event' && f.event) onEvent(f.event)
    },
    [onEvent]
  )
  const { connected } = useReconnectingWebSocket(enabled ? wsUrl('/api/sandbox/events') : null, onFrame)
  return connected
}
