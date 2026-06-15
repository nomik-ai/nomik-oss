import { useMutation, useQueryClient } from '@tanstack/react-query'
import { agentApi } from '../api/agentApi'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'

// Per-agent lifecycle mutations, scoped to ONE agent id. Each card owns its own
// instance, so `start.isPending` (etc.) is local to that card — clicking one
// agent's button no longer spins every other card's buttons (the bug from the
// single shared mutation in useAgents()).
//
// All invalidate the workspace agents list on success so the card re-reads the
// fresh row (status / runtime_session_id / engine·model). pause is the lone
// exception — it's pure runtime standby and doesn't change the agents-api row.
export function useAgentActions(agentId: string) {
  const qc = useQueryClient()
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspace?.id)
  const invalidate = () => qc.invalidateQueries({ queryKey: ['agents', workspaceId] })

  const start = useMutation({ mutationFn: () => agentApi.start(agentId), onSuccess: invalidate })
  const stop = useMutation({ mutationFn: () => agentApi.stop(agentId), onSuccess: invalidate })
  const pause = useMutation({ mutationFn: () => agentApi.pause(agentId) })
  // Domain lifecycle (persisted status flips). rest/wake = the standby pair
  // (active ⇄ resting); retire = terminal decommission (admin-gated server-side).
  const rest = useMutation({ mutationFn: () => agentApi.lifecycle.rest(agentId), onSuccess: invalidate })
  const wake = useMutation({ mutationFn: () => agentApi.lifecycle.wake(agentId), onSuccess: invalidate })
  const retire = useMutation({ mutationFn: () => agentApi.lifecycle.retire(agentId), onSuccess: invalidate })
  const recreate = useMutation({
    mutationFn: (lane: { engine: string; model: string; provider?: string; modelMode?: 'auto' | 'eco' | 'fixed' }) => agentApi.recreate(agentId, lane),
    onSuccess: invalidate,
  })
  const remove = useMutation({ mutationFn: () => agentApi.delete(agentId), onSuccess: invalidate })

  return { start, stop, pause, rest, wake, retire, recreate, remove }
}
