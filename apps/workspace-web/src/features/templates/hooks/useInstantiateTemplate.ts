import { useState, useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { instantiateTemplate, type InstantiateResult } from '../api/instantiateTemplate'
import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '@/features/agents/lib/queryKeys'
import type { AgentSpec } from '@/shared/types/agent'
import type { FleetTemplate } from '../types'

// One POST → backend materialises the chosen roster in a single request.
// Pass `overrides` to send a cherry-picked / edited list; omit to instantiate
// the template's full canonical roster. UI flips to a spinner during the
// request and renders the result envelope on completion.
export function useInstantiateTemplate() {
  const queryClient = useQueryClient()
  const [isInstantiating, setIsInstantiating] = useState(false)
  const [result, setResult] = useState<InstantiateResult | null>(null)

  const run = useCallback(
    async (template: FleetTemplate, overrides?: AgentSpec[]): Promise<InstantiateResult> => {
      setIsInstantiating(true)
      setResult(null)
      try {
        const res = await instantiateTemplate(template, overrides)
        setResult(res)
        return res
      } finally {
        setIsInstantiating(false)
        // Scope to the active workspace — agents are workspace-scoped
        // (`['agents', wsId]`); the bare prefix invalidated every workspace.
        queryClient.invalidateQueries({ queryKey: messagingKeys.agents(getActiveWorkspaceId() ?? '') })
      }
    },
    [queryClient],
  )

  return { run, isInstantiating, result }
}
