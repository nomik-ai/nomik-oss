import { useQuery } from '@tanstack/react-query'
import { boardApi } from '../api/boardApi'
import type { ListBoardTasksParams } from '../api/types'

// Polls every 15s — the projector upserts board_task as the crew works, so a steady refetch keeps the
// Kanban near-real-time. The channel filter is applied client-side over this set (the board's own
// tasks reveal which channels are live), so switching channels is instant and needs no re-query.
const REFRESH_MS = 15_000

export const useBoardTasks = (wsId: string, params: ListBoardTasksParams = {}) =>
  useQuery({
    queryKey: ['board-tasks', wsId, params.goal ?? null, params.channel ?? null, params.state ?? null] as const,
    queryFn: () => boardApi.listTasks(wsId, { limit: 200, ...params }),
    enabled: !!wsId,
    refetchInterval: REFRESH_MS,
  })
