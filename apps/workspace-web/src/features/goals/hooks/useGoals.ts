import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { goalsApi } from '../api/goalsApi'
import type { CreateGoalInput, UpdateGoalInput, CloseGoalInput } from '../api/types'

const key = (wsId: string) => ['goals', wsId] as const

export const useGoals = (wsId: string) =>
  useQuery({
    queryKey: key(wsId),
    queryFn: () => goalsApi.list(wsId),
    enabled: !!wsId,
  })

// Per-goal card stats. Separate query (graceful-degrades independently of the list). Polled so the
// cost-vs-budget meter tracks live agent spend (the spend accrues without a client mutation; without
// a poll the budget meter would lag the 15s-polled HUB feed beside it).
export const useGoalRollups = (wsId: string) =>
  useQuery({
    queryKey: ['goal-rollups', wsId] as const,
    queryFn: () => goalsApi.rollups(wsId),
    enabled: !!wsId,
    refetchInterval: 30_000,
  })

// The single-goal detail envelope: the goal + its two live, server-computed states (boundaryState +
// metricState). Polled so the live metric value (read off the moving work rows) + budget/deadline track
// without a client mutation — the HUB's scoreband should not lag the 15s-polled feed beside it.
export const useGoal = (wsId: string, id: string) =>
  useQuery({
    queryKey: ['goal', wsId, id] as const,
    queryFn: () => goalsApi.getDetail(wsId, id),
    enabled: !!wsId && !!id,
    refetchInterval: 15_000,
  })

// The HUB windows + feed. 15s poll — the hub is a live lens over moving work rows.
export const useGoalHub = (wsId: string, id: string) =>
  useQuery({
    queryKey: ['goal-hub', wsId, id] as const,
    queryFn: () => goalsApi.hub(wsId, id),
    enabled: !!wsId && !!id,
    refetchInterval: 15_000,
  })

export const useSubGoals = (wsId: string, parentId: string) =>
  useQuery({
    queryKey: ['goals', wsId, 'sub', parentId] as const,
    queryFn: () => goalsApi.list(wsId, { parent: parentId }),
    enabled: !!wsId && !!parentId,
  })

// A write touches the list (incl. ['goals', wsId, 'sub', …] by prefix), the rollups, and any open
// single-goal view — invalidate all three families.
const invalidateGoals = (qc: ReturnType<typeof useQueryClient>, wsId: string) => {
  qc.invalidateQueries({ queryKey: key(wsId) })
  qc.invalidateQueries({ queryKey: ['goal-rollups', wsId] })
  qc.invalidateQueries({ queryKey: ['goal', wsId] })
}

export const useCreateGoal = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateGoalInput) => goalsApi.create(wsId, input),
    onSuccess: () => invalidateGoals(qc, wsId),
  })
}

export const useUpdateGoal = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateGoalInput }) => goalsApi.update(wsId, id, patch),
    onSuccess: () => invalidateGoals(qc, wsId),
  })
}

// Close with a 2-D verdict (terminal status). Touches the same three query families as a write.
export const useCloseGoal = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: CloseGoalInput }) => goalsApi.close(wsId, id, input),
    onSuccess: () => invalidateGoals(qc, wsId),
  })
}
