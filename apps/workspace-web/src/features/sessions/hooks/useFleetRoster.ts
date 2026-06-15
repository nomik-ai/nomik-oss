// WS7 roster cutover — React Query hook over the agents-api roster fetch.
// Components that previously imported the static AGENT_CATALOG read this
// instead. The hook reads the same `active_workspace_id` localStorage key
// the SSO handoff seeds, so a freshly-handed-off session has a roster
// immediately (no second render needed).

import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { fetchFleetRoster, type FleetAgent } from '../api/fleetRosterClient'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'

export interface UseFleetRosterResult {
  agents: FleetAgent[]
  byId: Map<string, FleetAgent>
  isLoading: boolean
  isError: boolean
}

const EMPTY_AGENTS: FleetAgent[] = []

export function useFleetRoster(): UseFleetRosterResult {
  const workspaceId = useActiveWorkspaceId() ?? undefined

  const query = useQuery({
    queryKey: ['fleetRoster', workspaceId],
    queryFn: () => (workspaceId ? fetchFleetRoster(workspaceId) : Promise.resolve(EMPTY_AGENTS)),
    enabled: !!workspaceId,
    staleTime: 30_000,
  })

  const agents = query.data ?? EMPTY_AGENTS
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents])
  return { agents, byId, isLoading: query.isLoading, isError: query.isError }
}

// Convenience accessors that mirror the old static helpers — used by
// CreateSessionDialog and useChannelActions for "what's this agent's
// configured model / persona". Always-callable from outside React because
// they take the hook's result as input rather than reaching into module
// state.
export function getPersonaForAgent(roster: UseFleetRosterResult, agentId: string): Record<string, unknown> | undefined {
  return roster.byId.get(agentId)?.persona ?? undefined
}

export function getModelForAgent(roster: UseFleetRosterResult, agentId: string, fallback: string): string {
  return roster.byId.get(agentId)?.model ?? fallback
}
