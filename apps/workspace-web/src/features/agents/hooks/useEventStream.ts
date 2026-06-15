import { useCallback, useEffect, useState } from 'react'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { useSandboxEventSocket } from './useSandboxEventSocket'
import type { AgentEvent } from '../types'

const CAP = 2000 // keep memory bounded; the firehose can be busy

/**
 * The global event trace feed: backfills recent history from GET /events, then
 * live-appends from the WS tap. Only active while `enabled` (the panel is open), so
 * it costs nothing when closed. `agentId` scopes both backfill and live to one agent.
 */
export function useEventStream(enabled: boolean, agentId?: string) {
  const [events, setEvents] = useState<AgentEvent[]>([])

  // Backfill recent history whenever the panel opens or the agent scope changes.
  useEffect(() => {
    if (!enabled) { setEvents([]); return }
    let cancelled = false
    agentMessagingApi
      .getEvents({ limit: 400, agentId })
      .then((hist) => { if (!cancelled) setEvents(hist.slice(-CAP)) })
      .catch(() => { /* transport may be warming up */ })
    return () => { cancelled = true }
  }, [enabled, agentId])

  const onEvent = useCallback((e: AgentEvent) => {
    if (agentId && e.agentId !== agentId) return
    setEvents((prev) => {
      const next = prev.length >= CAP ? prev.slice(prev.length - CAP + 1) : prev.slice()
      next.push(e)
      return next
    })
  }, [agentId])

  const connected = useSandboxEventSocket(onEvent, enabled)

  return { events, connected, clear: () => setEvents([]) }
}
