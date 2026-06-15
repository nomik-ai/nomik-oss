// INTERACTION-TRACE — the inspector's data hook. Resolves any id (run/trace/message/thread)
// to a saga, then assembles the full DAG. workspaces-api is X-Workspace-Id scoped (same as the
// usage/mockqa surfaces); the authed-fetch shim owns auth/refresh, so we only attach the header.

import { useQuery } from '@tanstack/react-query'
import { workspaceApiClient } from '@/shared/api/client'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import type { InteractionTrace, TraceResolveResult } from './types'

export interface TraceResult {
  resolved: TraceResolveResult
  trace: InteractionTrace
}

// `success` envelope from @nomik/platform is { data, metadata }; the client returns the body as
// `res.data`, so the payload is `res.data.data`.
interface Envelope<T> {
  data: T
}

export function useTrace(key: string | null) {
  const workspaceId = useActiveWorkspaceId()
  return useQuery<TraceResult>({
    queryKey: ['interaction-trace', workspaceId, key],
    enabled: !!key && !!workspaceId,
    retry: false,
    staleTime: 15_000,
    queryFn: async () => {
      const headers = { 'X-Workspace-Id': workspaceId as string }
      const r = await workspaceApiClient.get<Envelope<TraceResolveResult>>('/v1/api/trace/resolve', {
        params: { key },
        headers,
      })
      const resolved = r.data.data
      const t = await workspaceApiClient.get<Envelope<InteractionTrace>>(
        `/v1/api/trace/${encodeURIComponent(resolved.traceId)}`,
        { headers },
      )
      return { resolved, trace: t.data.data }
    },
  })
}
