import { useQuery } from '@tanstack/react-query'
import { costApi } from '../api/costApi'
import type { RollupParams } from '../api/types'

// The SSE stream (useCostStream) invalidates this query on every billed turn, so the dashboard
// refreshes the moment money moves; this interval is only the no-stream safety net (f16).
const REFRESH_MS = 60_000

export const useCostRollup = (wsId: string, params: RollupParams) =>
  useQuery({
    queryKey: ['cost-rollup', wsId, params.groupBy ?? 'all', params.from ?? null, params.to ?? null] as const,
    queryFn: () => costApi.rollup(wsId, params),
    enabled: !!wsId,
    refetchInterval: REFRESH_MS,
  })
