import { useQuery } from '@tanstack/react-query'
import { contextGenesisApi } from '../api/contextGenesisApi'
import type { ProjectionScope } from '../lib/types'

// Context Genesis (B2 · G4/G5/G6) — the READ side. The graph, profile, and provenance are all reads
// of the FROZEN project() lens; the world colouring + the confirm step read the Context Manager list.
// Enabled only once the sweep has produced contexts (the page gates on it), so we never poll an empty
// graph during the metadata pass. `refetchMs` lets the page poll WHILE the sweep is still reading, so
// the graph/profile fill in live as discovery resolves more entities — then stop once it's done.

export function useContextProject(wsId: string, scope: ProjectionScope, enabled = true, refetchMs: number | false = false) {
  return useQuery({
    queryKey: ['ctx-genesis', 'project', wsId, scope.contexts ?? null, scope.topicRecordId ?? null, scope.depth ?? null, scope.sensitivity ?? null, scope.temporal ?? null],
    queryFn: ({ signal }) => contextGenesisApi.project(wsId, scope, signal),
    enabled: enabled && !!wsId,
    staleTime: 10_000,
    refetchInterval: refetchMs,
  })
}

export function useContexts(wsId: string, enabled = true, refetchMs: number | false = false) {
  return useQuery({
    queryKey: ['ctx-genesis', 'contexts', wsId],
    queryFn: ({ signal }) => contextGenesisApi.listContexts(wsId, signal),
    enabled: enabled && !!wsId,
    staleTime: 10_000,
    refetchInterval: refetchMs,
  })
}

// B3 (G7) — the ranked needs-you list. Read once the worlds are mapped (the page gates on it).
export function useNeedsYou(wsId: string, enabled = true) {
  return useQuery({
    queryKey: ['ctx-genesis', 'needs-you', wsId],
    queryFn: ({ signal }) => contextGenesisApi.needsYou(wsId, signal),
    enabled: enabled && !!wsId,
    staleTime: 10_000,
  })
}
