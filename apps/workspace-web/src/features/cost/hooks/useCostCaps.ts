import { useQuery } from '@tanstack/react-query'
import { costApi } from '../api/costApi'

// next-UX P3 (frame f16) — the cap gauges' read. Refreshed instantly by useCostStream's
// 'cap' events (query invalidation); the interval is only the no-stream safety net.
const REFRESH_MS = 60_000

export const useCostCaps = (wsId: string) =>
  useQuery({
    queryKey: ['cost-caps', wsId] as const,
    queryFn: () => costApi.caps(wsId),
    enabled: !!wsId,
    refetchInterval: REFRESH_MS,
  })
