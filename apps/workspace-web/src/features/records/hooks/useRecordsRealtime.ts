import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSandboxEventSocket } from '@/features/agents/hooks/useSandboxEventSocket'
import type { AgentEvent } from '@/features/agents/types'

/**
 * Live-update the records list for `objectType` when any record write lands anywhere in the workspace
 * (RECORDS-NOTION-GRADE-SPEC §7.4 — the Notion-multiplayer refetch). The firehose `record` event is ids-only
 * ({ objectType, recordId, op }); we invalidate the records-list query PREFIX (`['records-list', wsId, type]`,
 * matching every sort/filter/search variant), and the refetch is RLS/membership-scoped — so this is leak-safe
 * even though the events WS is workspace-global. Mirrors `useChannelListRealtime`.
 */
export function useRecordsRealtime(wsId: string | undefined, objectType: string | undefined): void {
  const qc = useQueryClient()
  const onEvent = useCallback(
    (e: AgentEvent) => {
      if (e.kind !== 'record' || !wsId) return
      const ot = (e.detail as { objectType?: string } | undefined)?.objectType
      if (!ot || (objectType && ot !== objectType)) return
      void qc.invalidateQueries({ queryKey: ['records-list', wsId, ot] })
    },
    [qc, wsId, objectType],
  )
  useSandboxEventSocket(onEvent)
}
