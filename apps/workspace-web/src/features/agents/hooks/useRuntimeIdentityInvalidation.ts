import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSandboxEventSocket } from './useSandboxEventSocket'
import type { AgentEvent } from '../types'

/**
 * AGENT-RUNTIME-IMAGE-VERSIONING.md §7 — invalidate the agent-profile query when
 * either of two realtime events lands on the global event WS:
 *   1. `runtime_identity` — the worker self-reported its baked-in identity (a
 *      fresh sandbox is up; the per-sandbox `runtime.image` needs refetching).
 *   2. `latest_image_updated` (§8, P4) — runtime-api refreshed its `latestImage`
 *      cache after `scripts/agents/rebuild-recreate.sh` POSTed `/build/refresh`;
 *      every agent's `runtime.isLatest` may have flipped.
 *
 * Cheap to mount: shares the global WS with `useEventStream` (single
 * connection per session); the hook only listens, never opens a second socket.
 */
export function useRuntimeIdentityInvalidation(agentId: string | null, enabled: boolean): void {
  const qc = useQueryClient()
  const onEvent = useCallback(
    (e: AgentEvent) => {
      if (e.event === 'runtime_identity') {
        if (agentId && e.agentId !== agentId) return
        qc.invalidateQueries({ queryKey: ['agent-profile', agentId] })
        return
      }
      if (e.event === 'latest_image_updated') {
        // Fleet-wide refresh — drift flag may flip on every agent.
        qc.invalidateQueries({ queryKey: ['agent-profile'] })
      }
    },
    [agentId, qc]
  )
  useSandboxEventSocket(onEvent, enabled && !!agentId)
}
