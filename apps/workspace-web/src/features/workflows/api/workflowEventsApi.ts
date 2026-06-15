// WS subscription wrapper for live workflow-run events. Server pushes:
//   { type: 'connected', runId, ts }
//   { type: 'step', phase, subject, payload }
//   { type: 'run.completed', subject, payload }
// (see services/workspaces-api/src/infrastructure/websocket/WorkflowRunStreamWebSocketService.ts)
//
// We use the shared useReconnectingWebSocket so a flaky link recovers
// without bespoke handling. The wsUrl helper appends ?token + ?workspaceId
// per the workspaces-api WS upgrade authorizer contract.

import { wsUrl } from '@/shared/lib/ws'
import { useReconnectingWebSocket } from '@/shared/hooks/useReconnectingWebSocket'
import type { RunEventFrame } from './types'

export function buildRunStreamUrl(workspaceId: string, runId: string): string {
  return wsUrl(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/workflow-runs/${encodeURIComponent(runId)}/stream`,
  )
}

export function useRunEventSocket(
  workspaceId: string | null,
  runId: string | null,
  onFrame: (frame: RunEventFrame) => void,
  enabled = true,
) {
  const url = enabled && workspaceId && runId ? buildRunStreamUrl(workspaceId, runId) : null
  return useReconnectingWebSocket(url, (raw) => {
    // Trust the server's frame shape — the WS service constructs every
    // frame from the known publish subjects. Cast through unknown so
    // future server-side additions surface as TS errors at use sites
    // rather than silent runtime drift.
    onFrame(raw as RunEventFrame)
  })
}
