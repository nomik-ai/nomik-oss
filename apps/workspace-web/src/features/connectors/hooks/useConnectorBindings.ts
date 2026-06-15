// Source-of-truth connector bindings for the active workspace.
//
// Wraps the SAME query the Manage › Connectors page uses (['connectors', ws, 'bindings'] →
// GET /v1/workspaces/:id/connectors) so the chat connect card and the Manage page share one cache
// entry and one fetch. Returns the set of connector kinds with an ACTIVE binding — the authoritative
// "is X connected?" signal the card derives its state from.
//
// `enabled` lets callers (e.g. a MessageRow with no connect card) subscribe to the shared cache
// without triggering a fetch; the card-bearing rows and useConnectorActivationSync drive the fetches.

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { connectionsApi } from '../manage/api/connectionsApi'

export function connectorBindingsQueryKey(workspaceId: string): readonly [string, string, string] {
  return ['connectors', workspaceId, 'bindings']
}

export function useConnectorBindings(
  workspaceId: string | null,
  enabled = true,
): { activeKinds: ReadonlySet<string>; isLoading: boolean } {
  const query = useQuery({
    queryKey: ['connectors', workspaceId ?? '', 'bindings'],
    queryFn: () => connectionsApi.listBindings(workspaceId as string),
    enabled: Boolean(workspaceId) && enabled,
    staleTime: 15_000,
  })
  const activeKinds = useMemo(() => {
    const set = new Set<string>()
    for (const b of query.data ?? []) if (b.status === 'active') set.add(b.kind)
    return set
  }, [query.data])
  return { activeKinds, isLoading: query.isLoading }
}
