// React Query hooks for the Voice feature. Mirrors features/connectors +
// features/agents: useQuery for reads, useMutation for writes, query-key
// invalidation on success. Workspace id is passed in (resolved from the
// workspace store at the page boundary) — the same convention connectionsApi
// uses for its header-scoped calls.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  voiceApi,
  type CallListFilters,
  type PlaceCallInput,
  type ProvisionNumberInput,
  type UpdateNumberInput,
} from '../api/voiceApi'

const numbersKey = (workspaceId: string) => ['voice', workspaceId, 'numbers'] as const
const callsKey = (workspaceId: string, filters: CallListFilters) =>
  ['voice', workspaceId, 'calls', filters] as const
const bindingsKey = (workspaceId: string) => ['voice', workspaceId, 'bindings'] as const

export function useVoiceNumbers(workspaceId: string) {
  return useQuery({
    queryKey: numbersKey(workspaceId),
    queryFn: () => voiceApi.listNumbers(workspaceId),
    enabled: !!workspaceId,
  })
}

export function useVoiceBindings(workspaceId: string) {
  return useQuery({
    queryKey: bindingsKey(workspaceId),
    queryFn: () => voiceApi.listVoiceBindings(workspaceId),
    enabled: !!workspaceId,
  })
}

export function useProvisionNumber(workspaceId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: ProvisionNumberInput) => voiceApi.provisionNumber(workspaceId, input),
    meta: { silentError: true },
    onSuccess: () => qc.invalidateQueries({ queryKey: numbersKey(workspaceId) }),
  })
}

export function useUpdateVoiceNumber(workspaceId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateNumberInput }) =>
      voiceApi.updateNumber(workspaceId, id, input),
    meta: { silentError: true },
    onSuccess: () => qc.invalidateQueries({ queryKey: numbersKey(workspaceId) }),
  })
}

export function useReleaseNumber(workspaceId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => voiceApi.releaseNumber(workspaceId, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: numbersKey(workspaceId) }),
  })
}

export function useCalls(workspaceId: string, filters: CallListFilters = {}) {
  return useQuery({
    queryKey: callsKey(workspaceId, filters),
    queryFn: () => voiceApi.listCalls(workspaceId, filters),
    enabled: !!workspaceId,
  })
}

export function usePlaceCall(workspaceId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: PlaceCallInput) => voiceApi.placeCall(workspaceId, input),
    meta: { silentError: true },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['voice', workspaceId, 'calls'] }),
  })
}
