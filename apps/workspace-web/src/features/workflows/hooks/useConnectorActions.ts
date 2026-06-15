import { useQuery } from '@tanstack/react-query'
import { connectorsApi } from '../api/connectorsApi'

export function useConnectorCatalog(workspaceId: string | null) {
  return useQuery({
    queryKey: ['connectorCatalog', workspaceId],
    queryFn: () => connectorsApi.listCatalog(workspaceId!),
    enabled: Boolean(workspaceId),
    staleTime: 5 * 60_000,
  })
}

export function useConnectorActions(workspaceId: string | null, kind: string | null) {
  return useQuery({
    queryKey: ['connectorActions', workspaceId, kind],
    queryFn: () => connectorsApi.listActions(workspaceId!, kind!),
    enabled: Boolean(workspaceId && kind),
    staleTime: 5 * 60_000,
  })
}
