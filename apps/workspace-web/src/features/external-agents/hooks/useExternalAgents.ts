import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { externalAgentsApi } from '../api/externalAgentsApi'
import type { RegisterExternalAgentInput } from '../api/types'

const key = (wsId: string) => ['external-agents', wsId] as const

export const useExternalAgents = (wsId: string) =>
  useQuery({
    queryKey: key(wsId),
    queryFn: () => externalAgentsApi.list(wsId),
    enabled: !!wsId,
  })

export const useRegisterExternalAgent = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: RegisterExternalAgentInput) => externalAgentsApi.register(wsId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(wsId) }),
  })
}

export const useRevokeExternalAgent = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => externalAgentsApi.revoke(wsId, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(wsId) }),
  })
}
