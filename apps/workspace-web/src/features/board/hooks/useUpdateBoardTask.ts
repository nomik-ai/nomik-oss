import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { agentMessagingApi } from '@/features/agents/api/agent-messaging-api'
import type { BoardTask } from '../api/types'

// next-UX P3 — human drag-to-move. KV stays the task system-of-record: the PATCH writes KV via
// runtime-api (the same /api/sandbox/tasks/:id path agents' operator board uses), which now publishes
// board.task.updated → the workspaces-api BoardTaskProjector → the board_task read-model this surface
// polls. We optimistically repaint every cached board-tasks variant so the card lands in its new lane
// instantly, and roll back on error — the records-plane onMutate/onError pattern (useRecords.ts).
export type TaskState = NonNullable<Parameters<typeof agentMessagingApi.updateTask>[1]['state']>

function setTaskState(qc: QueryClient, wsId: string, taskId: string, state: string): void {
  qc.setQueriesData<BoardTask[]>({ queryKey: ['board-tasks', wsId] }, (old) =>
    !old ? old : old.map((t) => (t.taskId === taskId ? { ...t, state } : t)),
  )
}

export function useUpdateBoardTask(wsId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ taskId, state }: { taskId: string; state: TaskState }) =>
      agentMessagingApi.updateTask(taskId, { state }),
    onMutate: async ({ taskId, state }) => {
      await qc.cancelQueries({ queryKey: ['board-tasks', wsId] })
      const prev = qc.getQueriesData<BoardTask[]>({ queryKey: ['board-tasks', wsId] })
      setTaskState(qc, wsId, taskId, state)
      return { prev }
    },
    onError: (_err, _vars, ctx) => {
      ctx?.prev?.forEach(([key, data]) => qc.setQueryData(key, data))
    },
    // Reconcile against the projector's truth (the write may also touch updatedAt/log) on the next tick.
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['board-tasks', wsId] }) },
  })
}
